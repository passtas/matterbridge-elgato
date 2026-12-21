/**
 * The plugin's slice of matterbridge's per-plugin storage
 * (`~/.matterbridge/matterbridge-elgato`). Three things live there:
 *
 * - the first display name ever seen for a serial, because that name is what pins the
 *   Matter `uniqueId` across restarts (docs/matterbridge-api-cheatsheet.md §3);
 * - the last scene seen on a Light Strip, so an off/on cycle can put it back;
 * - every light ever registered, with what it takes to build its endpoint without
 *   asking the light, so one that is off when the bridge starts is still on the
 *   bridge (docs/how-it-works.md, "Lights that are off at startup").
 *
 * Storage errors are logged at debug and otherwise ignored. Losing this costs a
 * remembered name, a scene or a light's place while it is off, never a device that
 * answers.
 */

import type { AnsiLogger } from "matterbridge/logger";

import type {
  AccessoryInfo,
  BatteryInfo,
  LightCapability,
  SceneLightState,
} from "./elgato/types.ts";

const NAMES_KEY = "deviceNames";
const SCENES_KEY = "scenes";
const LIGHTS_KEY = "lights";

/** A registered light, as much of it as building its endpoint needs. */
export interface RememberedLight {
  /** Last address it answered at, without the port. */
  address: string;
  port: number;
  /** Its `.local` name, for looking it up again if the address changed meanwhile. */
  hostname?: string;
  /** `accessory-info` at registration, without `wifi-info`. */
  info: AccessoryInfo;
  capability: LightCapability;
  /**
   * The battery reading the light was registered with. Its presence is what decides
   * the PowerSource feature set, which must match the endpoint controllers know.
   */
  battery?: BatteryInfo;
}

/** The part of matterbridge's `NodeStorage` this plugin uses. */
export interface StorageContext {
  get<T>(key: string, defaultValue?: T): Promise<T>;
  set<T>(key: string, value: T): Promise<unknown>;
}

export class PluginStorage {
  readonly #log: AnsiLogger;
  /** Read lazily: matterbridge assigns `platform.context` after the constructor runs. */
  readonly #context: () => StorageContext | undefined;
  #names = new Map<string, string>();
  #scenes = new Map<string, SceneLightState>();
  #lights = new Map<string, RememberedLight>();

  constructor(log: AnsiLogger, context: () => StorageContext | undefined) {
    this.#log = log;
    this.#context = context;
  }

  /** Load every map from disk. Call once, at the start of `onStart`. */
  async load(): Promise<void> {
    this.#names = await this.#read(NAMES_KEY);
    this.#scenes = await this.#read(SCENES_KEY);
    this.#lights = await this.#read(LIGHTS_KEY);
  }

  nameOf(serial: string): string | undefined {
    return this.#names.get(serial);
  }

  async rememberName(serial: string, deviceName: string): Promise<void> {
    if (this.#names.get(serial) === deviceName) return;
    this.#names.set(serial, deviceName);
    await this.#write(NAMES_KEY, this.#names);
  }

  sceneOf(serial: string): SceneLightState | undefined {
    return this.#scenes.get(serial);
  }

  rememberScene(serial: string, scene: SceneLightState): void {
    this.#scenes.set(serial, scene);
    void this.#write(SCENES_KEY, this.#scenes);
  }

  /** Every remembered light, by serial, as a copy. */
  lights(): Map<string, RememberedLight> {
    return new Map(this.#lights);
  }

  /** Save a light's record. A record that did not change costs no write. */
  async rememberLight(serial: string, light: RememberedLight): Promise<void> {
    const { "wifi-info": _wifi, ...info } = light.info;
    const record: RememberedLight = { ...light, info };
    if (JSON.stringify(this.#lights.get(serial)) === JSON.stringify(record)) return;
    this.#lights.set(serial, record);
    await this.#write(LIGHTS_KEY, this.#lights);
  }

  async #read<T>(key: string): Promise<Map<string, T>> {
    try {
      const stored = await this.#context()?.get<Record<string, T>>(key, {});
      return new Map(Object.entries(stored ?? {}));
    } catch (error) {
      this.#log.debug(`Could not read ${key} from plugin storage: ${(error as Error).message}`);
      return new Map();
    }
  }

  async #write<T>(key: string, values: Map<string, T>): Promise<void> {
    try {
      await this.#context()?.set(key, Object.fromEntries(values));
    } catch (error) {
      this.#log.debug(`Could not save ${key} to plugin storage: ${(error as Error).message}`);
    }
  }
}
