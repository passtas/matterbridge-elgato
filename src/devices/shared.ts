import type { MatterbridgeEndpoint } from "matterbridge";
import type { AnsiLogger } from "matterbridge/logger";
import { BridgedDeviceBasicInformation, PowerSource } from "matterbridge/matter/clusters";
import type { ClusterId } from "matterbridge/matter/types";

import type { ElgatoClient } from "../elgato/client.ts";
import type {
  AccessoryInfo,
  BatteryInfo,
  LightPatch,
  LightState,
  LightsResponse,
} from "../elgato/types.ts";
import {
  batteryUpdate,
  toBatChargeLevel,
  toBatChargeState,
  toMatterBatPercent,
  toMatterBatVoltage,
} from "../mapping.ts";
import { WriteQueue } from "../writeQueue.ts";

export const VENDOR_NAME = "Elgato";
export const UNREACHABLE_AFTER_FAILURES = 3;

// Named so the emitted `.d.ts` need not reference matterbridge's `@matter` internals.
export type AttributeWriter = (
  cluster: ClusterId | string,
  attribute: string,
  value: boolean | number | bigint | string | object | null,
  log?: AnsiLogger,
) => Promise<boolean>;

// Matterbridge writes these itself after the handler (docs/matterbridge-api-cheatsheet.md §4).
export type OwnedAttribute = "onOff" | "level" | "ct" | "hue" | "saturation";

export interface ApplyOptions {
  seed?: boolean;
  skip?: readonly OwnedAttribute[];
  command?: boolean;
}

export interface DeviceContext {
  serial: string;
  // Feeds `uniqueId` (docs/matterbridge-api-cheatsheet.md §3).
  deviceName: string;
  info: AccessoryInfo;
  client: ElgatoClient;
  log: AnsiLogger;
  vendorId: number;
  debug: boolean;
  colorDebounceMs: number;
  battery?: BatteryInfo;
  batteryPollEvery?: number;
  // Restored from storage: starts unreachable, and `battery` only picks the PowerSource features.
  offline?: boolean;
}

// Wired and Battery are exclusive features, fixed when the endpoint is built
// (docs/matterbridge-api-cheatsheet.md §3).
export const withPowerSource = (
  endpoint: MatterbridgeEndpoint,
  battery: BatteryInfo | undefined,
): MatterbridgeEndpoint => {
  if (battery === undefined) return endpoint.createDefaultPowerSourceWiredClusterServer();
  // The helper doubles its percent without rounding (96.05 → 192.1), so pass rounded halves.
  const halfPercents = toMatterBatPercent(battery.level);
  endpoint.createDefaultPowerSourceRechargeableBatteryClusterServer(
    halfPercents === null ? null : halfPercents / 2,
    toBatChargeLevel(battery.level) as PowerSource.BatChargeLevel,
    toMatterBatVoltage(battery.currentBatteryVoltage),
    PowerSource.BatReplaceability.NotReplaceable,
  );
  // The helper hard-codes IsNotCharging and setAttribute refuses an unregistered endpoint,
  // so set the initial state in the options matter.js reads defaults from.
  const powerSourceType = endpoint.behaviors.supported["powerSource"];
  const options = powerSourceType && endpoint.behaviors.optionsFor(powerSourceType);
  if (options) {
    Object.assign(options, { batChargeState: toBatChargeState(battery.status) });
  }
  return endpoint;
};

export abstract class ElgatoDevice {
  readonly serial: string;
  readonly deviceName: string;
  readonly endpoint: MatterbridgeEndpoint;
  protected readonly client: ElgatoClient;
  protected readonly log: AnsiLogger;
  protected readonly queue: WriteQueue;
  readonly hasBattery: boolean;
  readonly #batteryPollEvery: number;
  #probedBattery: BatteryInfo | undefined;
  #ticks = 0;
  #pendingPercent: number | null = null;
  #failures = 0;
  #reachable = true;
  #seeded = false;
  #seeding: Promise<void> | undefined;
  // Restored and not yet confirmed by serial: its old address may now be another light's.
  #unconfirmed = false;

  constructor(context: DeviceContext) {
    this.serial = context.serial;
    this.deviceName = context.deviceName;
    this.client = context.client;
    this.log = context.log;
    this.hasBattery = context.battery !== undefined;
    this.#probedBattery = context.offline === true ? undefined : context.battery;
    this.#batteryPollEvery = Math.max(1, Math.floor(context.batteryPollEvery ?? 1));
    this.queue = new WriteQueue((patch) => {
      if (this.#unconfirmed) {
        return Promise.reject(
          new Error(`it has not answered since the bridge started, so nothing was sent`),
        );
      }
      return this.client.putLights(patch);
    });
    this.endpoint = this.createEndpoint(context);
    if (context.offline === true) this.#startUnreachable();
    this.registerHandlers();
  }

  // setAttribute refuses an unregistered endpoint, so override defaults as withPowerSource does.
  #startUnreachable(): void {
    this.#reachable = false;
    this.#unconfirmed = true;
    const type = this.endpoint.behaviors.supported["bridgedDeviceBasicInformation"];
    const options = type && this.endpoint.behaviors.optionsFor(type);
    if (options) Object.assign(options, { reachable: false });
  }

  protected abstract createEndpoint(context: DeviceContext): MatterbridgeEndpoint;
  protected abstract registerHandlers(): void;
  protected abstract applyState(light: LightState, options?: ApplyOptions): Promise<void>;

  confirmIdentity(): void {
    this.#unconfirmed = false;
  }

  async seed(): Promise<void> {
    if (this.#unconfirmed) return;
    this.#seeding ??= this.#seed().finally(() => {
      this.#seeding = undefined;
    });
    await this.#seeding;
  }

  async #seed(): Promise<void> {
    const light = await this.readLight();
    if (!light) return;
    await this.applyState(light, { seed: true });
    this.#seeded = true;
    await this.#readBattery(true);
  }

  // The battery rides this tick, after the light answered: the firmware serves one request at
  // a time, so an offline light would cost a second timeout (docs/elgato-protocol.md §2).
  async poll(): Promise<void> {
    if (this.#unconfirmed) return;
    if (!this.#seeded && this.#seeding === undefined) {
      await this.seed();
      return;
    }
    // A tick must read the light itself, or a failure would go uncounted.
    await this.#seeding;
    const light = await this.readLight();
    if (!light) return;
    await this.applyState(light);
    this.#ticks += 1;
    if (this.#ticks % this.#batteryPollEvery === 0) await this.#readBattery(false);
  }

  // A failure never counts towards `unreachable`: the light itself just answered.
  async #readBattery(seed: boolean): Promise<void> {
    if (!this.hasBattery) return;
    const probed = this.#probedBattery;
    this.#probedBattery = undefined;
    if (seed && probed) {
      await this.applyBattery(probed, true);
      return;
    }
    let info: BatteryInfo;
    try {
      info = await this.client.getBatteryInfo();
    } catch (error) {
      this.log.debug(
        `${this.deviceName}: battery read failed, keeping the last values: ${(error as Error).message}`,
      );
      return;
    }
    await this.applyBattery(info, seed);
  }

  protected async applyBattery(info: BatteryInfo, seed = false): Promise<void> {
    const push = this.attributeWriter(seed);
    const reported = seed
      ? { batPercentRemaining: null, batChargeLevel: -1, batVoltage: null }
      : {
          batPercentRemaining: this.endpoint.getAttribute(PowerSource.id, "batPercentRemaining") as
            | number
            | null,
          batChargeLevel: this.endpoint.getAttribute(PowerSource.id, "batChargeLevel") as number,
          batVoltage: this.endpoint.getAttribute(PowerSource.id, "batVoltage") as number | null,
          pendingPercent: this.#pendingPercent,
        };
    const { attributes, pendingPercent } = batteryUpdate(reported, info);
    this.#pendingPercent = pendingPercent;
    for (const [attribute, value] of Object.entries(attributes)) {
      await push(PowerSource.id, attribute, value as number, this.log);
    }
  }

  protected async write(patch: LightPatch, skip: readonly OwnedAttribute[] = []): Promise<boolean> {
    try {
      await this.applyEcho(await this.queue.push(patch), skip);
      return true;
    } catch (error) {
      // Never fail the Matter command: the next poll reconciles.
      this.log.error(`${this.deviceName} did not accept the change: ${(error as Error).message}`);
      return false;
    }
  }

  protected async applyEcho(
    response: LightsResponse,
    skip: readonly OwnedAttribute[] = [],
  ): Promise<void> {
    const light = response.lights[0];
    // The PUT response equals a following GET, so no re-GET (docs/elgato-protocol.md §5).
    if (light) await this.applyState(light, { skip, command: true });
    await this.setReachable(true);
  }

  async flush(): Promise<void> {
    await this.queue.settled();
  }

  async refreshLabel(displayName: string): Promise<void> {
    if (!displayName) return;
    await this.endpoint.updateAttribute(
      BridgedDeviceBasicInformation.id,
      "nodeLabel",
      displayName.slice(0, 32),
      this.log,
    );
  }

  protected async readLight(): Promise<LightState | undefined> {
    let response: LightsResponse;
    try {
      response = await this.client.getLights();
    } catch (error) {
      await this.#markFailure(error);
      return undefined;
    }
    const light = response.lights[0];
    if (!light) {
      await this.#markFailure(new Error("the device reported no lights"));
      return undefined;
    }
    this.#failures = 0;
    await this.setReachable(true);
    return light;
  }

  async #markFailure(error: unknown): Promise<void> {
    this.#failures += 1;
    this.log.debug(
      `${this.deviceName}: poll failed (${this.#failures}/${UNREACHABLE_AFTER_FAILURES}): ${(error as Error).message}`,
    );
    if (this.#failures >= UNREACHABLE_AFTER_FAILURES) await this.setReachable(false);
  }

  protected async setReachable(reachable: boolean): Promise<void> {
    if (this.#reachable === reachable) return;
    this.#reachable = reachable;
    this.#failures = reachable ? 0 : this.#failures;
    // A Key Light Mini saving energy turns Wi-Fi off on low battery (#2, docs/troubleshooting.md).
    const hint = this.hasBattery
      ? " (on battery it may have switched its Wi-Fi off to save energy)"
      : "";
    this.log.notice(
      reachable
        ? `${this.deviceName} is answering again at ${this.client.host}`
        : `${this.deviceName} stopped answering at ${this.client.host}, reporting it as unreachable${hint}`,
    );
    await this.endpoint.updateAttribute(
      BridgedDeviceBasicInformation,
      "reachable",
      reachable,
      this.log,
    );
  }

  get reachable(): boolean {
    return this.#reachable;
  }

  // Polling diffs so unchanged values do not spam every fabric. Bound to the `ClusterId`
  // overload: pass `OnOff.id`, not `OnOff`.
  protected attributeWriter(seed?: boolean): AttributeWriter {
    return seed
      ? this.endpoint.setAttribute.bind(this.endpoint)
      : this.endpoint.updateAttribute.bind(this.endpoint);
  }

  dispose(): void {
    // Subclasses with timers override this.
  }
}
