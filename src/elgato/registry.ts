// Keyed by serial, never the TXT `id`, which is not stable (docs/elgato-protocol.md §1).

import type { ElgatoClient } from "./client.ts";
import type { AccessoryInfo, BatteryInfo, LightCapability } from "./types.ts";

export interface DeviceRecord {
  serial: string;
  client: ElgatoClient;
  info: AccessoryInfo;
  capability: LightCapability;
  battery?: BatteryInfo;
}

export class DeviceRegistry {
  readonly #bySerial = new Map<string, DeviceRecord>();

  get size(): number {
    return this.#bySerial.size;
  }

  has(serial: string): boolean {
    return this.#bySerial.has(serial);
  }

  get(serial: string): DeviceRecord | undefined {
    return this.#bySerial.get(serial);
  }

  add(record: DeviceRecord): void {
    this.#bySerial.set(record.serial, record);
  }

  updateHost(serial: string, host: string): boolean {
    const record = this.#bySerial.get(serial);
    if (!record || record.client.host === host) return false;
    record.client.host = host;
    return true;
  }
}
