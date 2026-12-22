// Matterbridge never applies schema defaults (docs/matterbridge-api-cheatsheet.md §1), and users
// edit the config by hand, so every key is defaulted and type-checked here.

import type { PlatformConfig } from "matterbridge";

export const DEFAULT_POLL_INTERVAL_MS = 3000;
export const MIN_POLL_INTERVAL_MS = 1000;
export const DEFAULT_COLOR_DEBOUNCE_MS = 400;
export const DISCOVERY_WINDOW_MS = 3000;
export const SHUTDOWN_FLUSH_TIMEOUT_MS = 2000;
export const RETRY_INITIAL_MS = 10_000;
export const RETRY_MAX_MS = 5 * 60_000;
export const RETRY_TICK_MS = 5000;

export const nextRetryDelayMs = (previousMs: number): number =>
  Math.min(previousMs * 2, RETRY_MAX_MS);

// Repeated mDNS queries must back off to at least an hour apart (RFC 6762 §5.2).
export const REQUERY_INITIAL_MS = 60_000;
export const REQUERY_MAX_MS = 60 * 60_000;

export interface ManualDevice {
  host: string;
  name?: string;
}

export const manualDevices = (config: PlatformConfig): ManualDevice[] => {
  if (!Array.isArray(config.devices)) return [];
  return config.devices.flatMap((entry) => {
    if (typeof entry === "object" && entry !== null) {
      const { host, name } = entry as { host?: unknown; name?: unknown };
      if (typeof host === "string" && host.length > 0) {
        return [typeof name === "string" && name.length > 0 ? { host, name } : { host }];
      }
    }
    return [];
  });
};

export const pollIntervalMs = (config: PlatformConfig): number => {
  const configured = Number(config.pollInterval ?? DEFAULT_POLL_INTERVAL_MS);
  if (!Number.isFinite(configured)) return DEFAULT_POLL_INTERVAL_MS;
  return Math.max(MIN_POLL_INTERVAL_MS, configured);
};

export const colorDebounceMs = (config: PlatformConfig): number => {
  const configured = Number(config.colorDebounce ?? DEFAULT_COLOR_DEBOUNCE_MS);
  return Number.isFinite(configured) ? Math.max(0, configured) : DEFAULT_COLOR_DEBOUNCE_MS;
};

export const mdnsEnabled = (config: PlatformConfig): boolean => config.enableMdns !== false;

// Only an exact `true`: it changes what is stored on the user's light.
export const preserveSceneOnOff = (config: PlatformConfig): boolean =>
  config.preserveSceneOnOff === true;

export const BATTERY_POLL_INTERVAL_MS = 30_000;

// On every Nth poll tick, never its own timer: one request at a time (docs/elgato-protocol.md §2).
export const batteryPollEvery = (config: PlatformConfig): number =>
  Math.max(1, Math.round(BATTERY_POLL_INTERVAL_MS / pollIntervalMs(config)));

// Then the light is added without a battery rather than lost; a restart asks again.
export const BATTERY_PROBE_ATTEMPTS = 3;
