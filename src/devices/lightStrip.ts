// Any light without `temperature`: HSV or scene schema (docs/elgato-protocol.md §4b, §4c).

import { MatterbridgeEndpoint, bridgedNode, extendedColorLight, powerSource } from "matterbridge";
import { ColorControl, LevelControl, OnOff } from "matterbridge/matter/clusters";
import {
  kelvinToRGB,
  miredToKelvin,
  rgbColorToHslColor,
  xyColorToRgbColor,
} from "matterbridge/utils";

import { ElgatoHttpError } from "../elgato/client.ts";
import type { LightState, LightsResponse, SceneLightState } from "../elgato/types.ts";
import {
  MIN_LEVEL,
  clamp,
  hsvSaturation,
  isSceneState,
  toElgatoBrightness,
  toElgatoHue,
  toElgatoSaturation,
  toMatterHue,
  toMatterLevel,
  toMatterSaturation,
} from "../mapping.ts";
import { type SceneStore, sameScene, sceneToPatch } from "./scenes.ts";
import {
  type ApplyOptions,
  type DeviceContext,
  ElgatoDevice,
  type OwnedAttribute,
  VENDOR_NAME,
  withPowerSource,
} from "./shared.ts";

// ExtendedColorLight must have ColorTemperature and the default server advertises 147–500
// mireds; the strip has no white channel, so a CT command becomes an HSV write.
export const STRIP_CT_MIN_MIREDS = 147;
export const STRIP_CT_MAX_MIREDS = 500;

export interface StripContext extends DeviceContext {
  sceneStore?: SceneStore;
  preserveSceneOnOff?: boolean;
}

export class LightStripDevice extends ElgatoDevice {
  readonly #sceneStore: SceneStore | undefined;
  readonly #colorDebounceMs: number;
  readonly #preserveSceneOnOff: boolean;
  #cachedScene: SceneLightState | undefined;
  #sceneActive = false;
  // Schema 4c with `on: 0`: off, but holding its scene.
  #sceneParked = false;
  #resumeScene = false;
  // Bumped by every power command, so a pending off can tell it was overtaken.
  #powerGeneration = 0;
  #colorMode: ColorControl.ColorMode | undefined;
  #colorTimer: NodeJS.Timeout | undefined;
  #pendingHue: number | undefined;
  #pendingSaturation: number | undefined;

  constructor(context: StripContext) {
    super(context);
    this.#colorDebounceMs = context.colorDebounceMs;
    this.#sceneStore = context.sceneStore;
    this.#preserveSceneOnOff = context.preserveSceneOnOff === true;
    this.#cachedScene = context.sceneStore?.load(context.serial);
  }

  get cachedScene(): SceneLightState | undefined {
    return this.#cachedScene;
  }

  get sceneActive(): boolean {
    return this.#sceneActive;
  }

  get resumeScene(): boolean {
    return this.#resumeScene;
  }

  get sceneParked(): boolean {
    return this.#sceneParked;
  }

  protected override createEndpoint(context: DeviceContext): MatterbridgeEndpoint {
    const endpoint = new MatterbridgeEndpoint(
      [extendedColorLight, bridgedNode, powerSource],
      { id: context.serial },
      context.debug,
    )
      .createDefaultIdentifyClusterServer()
      .createDefaultBridgedDeviceBasicInformationClusterServer(
        context.deviceName,
        context.serial,
        context.vendorId,
        VENDOR_NAME,
        context.info.productName,
        context.info.firmwareBuildNumber,
        context.info.firmwareVersion,
        Number(context.info.hardwareRevision) || 1,
        String(context.info.hardwareRevision),
      )
      .createDefaultOnOffClusterServer()
      .createDefaultLevelControlClusterServer()
      .createDefaultColorControlClusterServer();
    return withPowerSource(endpoint, context.battery).addRequiredClusterServers();
  }

  protected override registerHandlers(): void {
    this.endpoint
      .addCommandHandler("identify", ({ request }) => {
        this.log.info(`${this.deviceName}: identify for ${request.identifyTime}s`);
      })
      .addCommandHandler("on", async () => {
        const generation = ++this.#powerGeneration;
        // A parked strip reverts to HSV on a bare `on: 1`; only the scene body resumes it
        // (docs/elgato-protocol.md, Addendum).
        const parked = this.#preserveSceneOnOff && this.#sceneParked;
        if ((this.#resumeScene || parked) && this.#cachedScene) {
          this.log.info(`${this.deviceName}: putting the scene "${this.#cachedScene.name}" back`);
          // Keep the intent if the write failed, or if an off queued behind it set it again.
          const resumed = await this.write(sceneToPatch(this.#cachedScene), ["onOff"]);
          if (resumed && generation === this.#powerGeneration) this.#resumeScene = false;
          return;
        }
        await this.write({ on: 1 }, ["onOff"]);
      })
      .addCommandHandler("off", async () => {
        await this.#switchOff(++this.#powerGeneration, ["onOff"]);
      })
      .addCommandHandler("moveToLevel", async ({ request }) => {
        this.#resumeScene = false;
        await this.write({ brightness: toElgatoBrightness(request.level) }, ["level"]);
      })
      .addCommandHandler("moveToLevelWithOnOff", async ({ request }) => {
        // matter.js crops to minLevel 1 and couples OnOff there: level 1 is an off.
        const generation = ++this.#powerGeneration;
        if (request.level <= MIN_LEVEL) {
          await this.#switchOff(generation, ["level", "onOff"]);
          return;
        }
        this.#resumeScene = false;
        await this.write({ on: 1, brightness: toElgatoBrightness(request.level) }, [
          "level",
          "onOff",
        ]);
      })
      .addCommandHandler("moveToHueAndSaturation", async ({ request }) => {
        this.#cancelColorDebounce();
        await this.#writeColor(request.hue, request.saturation);
      })
      .addCommandHandler("moveToHue", ({ request }) => {
        this.#pendingHue = request.hue;
        this.#scheduleColorWrite();
      })
      .addCommandHandler("moveToSaturation", ({ request }) => {
        this.#pendingSaturation = request.saturation;
        this.#scheduleColorWrite();
      })
      .addCommandHandler("moveToColor", async ({ request }) => {
        const rgb = xyColorToRgbColor(request.colorX / 65536, request.colorY / 65536);
        this.#cancelColorDebounce();
        await this.#writeColor(
          toMatterHue(rgbColorToHslColor(rgb).h),
          toMatterSaturation(hsvSaturation(rgb)),
        );
      })
      .addCommandHandler("moveToColorTemperature", async ({ request }) => {
        // Approximate the white point on the wheel: the strip has no `temperature`
        // (docs/elgato-protocol.md §9).
        const mireds = clamp(
          Math.round(request.colorTemperatureMireds),
          STRIP_CT_MIN_MIREDS,
          STRIP_CT_MAX_MIREDS,
        );
        const rgb = kelvinToRGB(miredToKelvin(mireds));
        this.#cancelColorDebounce();
        await this.#writeColor(
          toMatterHue(rgbColorToHslColor(rgb).h),
          toMatterSaturation(hsvSaturation(rgb)),
          ["ct"],
        );
      });
  }

  // A bare `{on: 0}` destroys a scene (docs/elgato-protocol.md §8); with preserveSceneOnOff the
  // scene goes out with `on: 0` and the strip parks with it (Addendum).
  async #switchOff(generation: number, skip: readonly OwnedAttribute[]): Promise<void> {
    if (this.#sceneActive) this.#resumeScene = true;
    const scene = this.#canPark() ? this.#cachedScene : undefined;
    if (!scene) {
      await this.write({ on: 0 }, skip);
      return;
    }

    let response: LightsResponse;
    try {
      response = await this.queue.push({ ...sceneToPatch(scene), on: 0 });
    } catch (error) {
      await this.#parkRejected(error, scene, generation, skip);
      return;
    }
    // Outside the try: the park landed, and a bare off now would destroy it.
    try {
      await this.applyEcho(response, skip);
    } catch (error) {
      this.log.error(`${this.deviceName}: parked, but ${(error as Error).message}`);
    }
  }

  // Only when settled: a pending write may have destroyed the scene already, and the queue
  // would fold it into the scene body and drop it.
  #canPark(): boolean {
    return (
      this.#preserveSceneOnOff &&
      this.#sceneActive &&
      this.queue.idle &&
      this.#colorTimer === undefined &&
      this.#pendingHue === undefined &&
      this.#pendingSaturation === undefined
    );
  }

  async #parkRejected(
    error: unknown,
    scene: SceneLightState,
    generation: number,
    skip: readonly OwnedAttribute[],
  ): Promise<void> {
    const message = (error as Error).message;
    // Only a refusal proves the park did not land; a timeout may hide one that did, which a
    // bare off would destroy. So the next poll reconciles instead.
    if (!(error instanceof ElgatoHttpError) || !error.refused) {
      this.log.error(`${this.deviceName} did not accept the change: ${message}`);
      return;
    }
    // A newer on or off overtook this one; a bare off now would land after it.
    if (generation !== this.#powerGeneration) {
      this.log.debug(`${this.deviceName}: could not park "${scene.name}" (${message}), superseded`);
      return;
    }
    // One bare off, no retry of a body the Strip 400s (docs/elgato-protocol.md §6).
    this.log.debug(
      `${this.deviceName}: could not park "${scene.name}" (${message}), switching off without it`,
    );
    await this.write({ on: 0 }, skip);
  }

  // Controllers send hue and saturation separately (docs/matterbridge-api-cheatsheet.md §4).
  #scheduleColorWrite(): void {
    this.#cancelColorDebounce();
    this.#colorTimer = setTimeout(() => {
      void this.flushPendingColor();
    }, this.#colorDebounceMs);
    this.#colorTimer.unref();
  }

  #cancelColorDebounce(): void {
    if (this.#colorTimer) clearTimeout(this.#colorTimer);
    this.#colorTimer = undefined;
  }

  async flushPendingColor(): Promise<void> {
    this.#cancelColorDebounce();
    if (this.#pendingHue === undefined && this.#pendingSaturation === undefined) return;
    const hue =
      this.#pendingHue ?? this.endpoint.getAttribute(ColorControl.id, "currentHue", this.log) ?? 0;
    const saturation =
      this.#pendingSaturation ??
      this.endpoint.getAttribute(ColorControl.id, "currentSaturation", this.log) ??
      0;
    this.#pendingHue = undefined;
    this.#pendingSaturation = undefined;
    await this.#writeColor(hue as number, saturation as number);
  }

  async #writeColor(
    matterHue: number,
    matterSaturation: number,
    extraSkip: readonly OwnedAttribute[] = [],
  ): Promise<void> {
    this.#resumeScene = false;
    // No `on`: a color command must not power the light on, or OnOff would disagree.
    await this.write(
      { hue: toElgatoHue(matterHue), saturation: toElgatoSaturation(matterSaturation) },
      ["hue", "saturation", ...extraSkip],
    );
  }

  protected override async applyState(
    light: LightState,
    options: ApplyOptions = {},
  ): Promise<void> {
    const skip = options.skip ?? [];
    const push = this.attributeWriter(options.seed);

    this.#sceneActive = isSceneState(light);
    this.#sceneParked = this.#sceneActive && light.on === 0;
    if (isSceneState(light)) {
      // Saved only when new: a parked strip reports its scene every poll all night.
      const changed = !this.#cachedScene || !sameScene(this.#cachedScene, light);
      this.#cachedScene = light;
      if (changed) this.#sceneStore?.save(this.serial, light);
    }

    if (!skip.includes("onOff")) await push(OnOff.id, "onOff", light.on === 1, this.log);
    if (light.brightness !== undefined && !skip.includes("level")) {
      await push(LevelControl.id, "currentLevel", toMatterLevel(light.brightness), this.log);
    }

    // A scene has no hue/saturation: keep the last color, or on a cold seed use keyframe one.
    if (this.#sceneActive) {
      const first = options.seed ? this.#cachedScene?.scene[0] : undefined;
      if (first) {
        await push(ColorControl.id, "currentHue", toMatterHue(first.hue), this.log);
        await push(
          ColorControl.id,
          "currentSaturation",
          toMatterSaturation(first.saturation),
          this.log,
        );
      }
      return;
    }

    if (light.hue !== undefined && !skip.includes("hue")) {
      await push(ColorControl.id, "currentHue", toMatterHue(light.hue), this.log);
    }
    if (light.saturation !== undefined && !skip.includes("saturation")) {
      await push(
        ColorControl.id,
        "currentSaturation",
        toMatterSaturation(light.saturation),
        this.log,
      );
    }
    // Never from a command handler (docs/matterbridge-api-cheatsheet.md §4).
    if (!options.command && (light.hue !== undefined || light.saturation !== undefined)) {
      await this.#setColorMode(ColorControl.ColorMode.CurrentHueAndCurrentSaturation);
    }
  }

  // `configureColorControlMode` does not diff, and would log "0 to 0" on every poll.
  async #setColorMode(mode: ColorControl.ColorMode): Promise<void> {
    if (this.#colorMode === mode) return;
    this.#colorMode = mode;
    await this.endpoint.configureColorControlMode(mode);
  }

  override async flush(): Promise<void> {
    await this.flushPendingColor();
    await super.flush();
  }

  override dispose(): void {
    this.#cancelColorDebounce();
    super.dispose();
  }
}
