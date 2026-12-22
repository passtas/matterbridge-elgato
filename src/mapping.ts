// Elgato ⇄ Matter conversions. Neither firmware clamps, so the clamps here are the only ones
// (docs/elgato-protocol.md §6, §9).

import type { LightCapability, LightState, SceneLightState } from "./elgato/types.ts";

// 0 is legal but leaves the light on at zero output.
export const MIN_BRIGHTNESS = 3;
export const MAX_BRIGHTNESS = 100;
export const MIN_MIREDS = 143;
export const MAX_MIREDS = 344;
export const MIN_LEVEL = 1;
export const MAX_LEVEL = 254;
export const MAX_HUE = 254;
export const MAX_SATURATION = 254;

export const clamp = (value: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, value));

export const toMatterLevel = (brightness: number): number =>
  clamp(
    Math.round(1 + ((clamp(brightness, MIN_BRIGHTNESS, MAX_BRIGHTNESS) - 3) * 253) / 97),
    MIN_LEVEL,
    MAX_LEVEL,
  );

export const toElgatoBrightness = (level: number): number =>
  clamp(
    Math.round(3 + ((clamp(level, MIN_LEVEL, MAX_LEVEL) - 1) * 97) / 253),
    MIN_BRIGHTNESS,
    MAX_BRIGHTNESS,
  );

export const toMatterMireds = (temperature: number): number =>
  clamp(Math.round(temperature), MIN_MIREDS, MAX_MIREDS);

export const toElgatoTemperature = (mireds: number): number =>
  clamp(Math.round(mireds), MIN_MIREDS, MAX_MIREDS);

// The Strip stores `hue: 360.0` verbatim, so `% 360` keeps red at 0.
export const toMatterHue = (hue: number): number =>
  clamp(Math.round((clamp(hue, 0, 360) % 360) * (254 / 360)), 0, MAX_HUE);

// Whole degrees: the Strip truncates fractions, so this round-trips exactly
// (docs/elgato-protocol.md, Addendum).
export const toElgatoHue = (hue: number): number =>
  Math.round(clamp(hue, 0, MAX_HUE) * (360 / 254)) % 360;

export const toMatterSaturation = (saturation: number): number =>
  clamp(Math.round(clamp(saturation, 0, 100) * (254 / 100)), 0, MAX_SATURATION);

export const toElgatoSaturation = (saturation: number): number =>
  Math.round(clamp(saturation, 0, MAX_SATURATION) * (100 / 254));

// Not matterbridge's HSL: a near-white like rgb(250,246,255) is 100 % HSL-saturated, and the
// Strip is an HSV device. Hue agrees, so only saturation is recomputed.
export const hsvSaturation = (rgb: { r: number; g: number; b: number }): number => {
  const max = Math.max(rgb.r, rgb.g, rgb.b);
  const min = Math.min(rgb.r, rgb.g, rgb.b);
  return max === 0 ? 0 : ((max - min) / max) * 100;
};

export const isSceneState = (light: LightState): light is SceneLightState =>
  Array.isArray(light.scene) && light.scene.length > 0 && typeof light.id === "string";

// Never by `dt`: an unlisted model still has to work (docs/elgato-protocol.md §1).
export const detectCapability = (light: LightState): LightCapability =>
  light.temperature !== undefined ? "ct" : "color";

// Naming only, never a capability check. From python-elgato `BOARD_TYPES`, plus 200 and 70.
export const DEVICE_TYPE_NAMES: Readonly<Record<number, string>> = {
  53: "Elgato Key Light",
  70: "Elgato Light Strip",
  200: "Elgato Key Light Air",
  201: "Elgato Ring Light",
  202: "Elgato Key Light Mini",
  205: "Elgato Key Light MK.2",
  206: "Elgato Light Strip Pro",
  210: "Elgato Key Light Neo",
  // TLS, not the HTTP API (elgato/unsupported.ts).
  214: "Elgato Key Light Air MK.2",
};

export const deviceTypeName = (dt: number | undefined): string =>
  (dt !== undefined && DEVICE_TYPE_NAMES[dt]) || "Elgato light";

// Matter's PowerSource enums, spelled out to keep this module free of runtime imports;
// test/mapping.test.ts checks them against the installed ones.
export const BAT_CHARGE_LEVEL = { Ok: 0, Warning: 1, Critical: 2 } as const;
export const BAT_CHARGE_STATE = {
  Unknown: 0,
  IsCharging: 1,
  IsAtFullCharge: 2,
  IsNotCharging: 3,
} as const;

export const BATTERY_WARNING_PERCENT = 20;
export const BATTERY_CRITICAL_PERCENT = 10;
// Half-percent units.
export const MAX_BAT_PERCENT_REMAINING = 200;

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const toMatterBatPercent = (level: unknown): number | null =>
  isNumber(level) ? clamp(Math.round(level * 2), 0, MAX_BAT_PERCENT_REMAINING) : null;

export const toBatChargeLevel = (level: unknown): number => {
  if (!isNumber(level)) return BAT_CHARGE_LEVEL.Ok;
  if (level < BATTERY_CRITICAL_PERCENT) return BAT_CHARGE_LEVEL.Critical;
  if (level < BATTERY_WARNING_PERCENT) return BAT_CHARGE_LEVEL.Warning;
  return BAT_CHARGE_LEVEL.Ok;
};

// `1` (pre-charge) is unconfirmed on hardware (docs/elgato-protocol.md §3, Key Light Mini).
export const toBatChargeState = (status: unknown): number => {
  switch (status) {
    case 0:
      return BAT_CHARGE_STATE.IsNotCharging;
    case 1:
    case 2:
      return BAT_CHARGE_STATE.IsCharging;
    case 3:
      return BAT_CHARGE_STATE.IsAtFullCharge;
    default:
      return BAT_CHARGE_STATE.Unknown;
  }
};

export const toMatterBatVoltage = (millivolts: unknown): number | null =>
  isNumber(millivolts) && millivolts >= 0 ? Math.round(millivolts) : null;

export const BAT_VOLTAGE_HYSTERESIS_MV = 20;
export const BAT_PERCENT_HYSTERESIS = 2;

export interface ReportedBattery {
  batPercentRemaining: number | null;
  batChargeLevel: number;
  batVoltage: number | null;
  pendingPercent?: number | null;
}

export interface BatteryUpdate {
  batPercentRemaining?: number;
  batChargeLevel: number;
  batChargeState: number;
  batVoltage?: number;
}

export interface BatteryDecision {
  attributes: BatteryUpdate;
  pendingPercent: number | null;
}

const movedBy = (previous: number | null, next: number, step: number): boolean =>
  previous === null || Math.abs(next - previous) >= step;

// Hysteresis for the firmware's wobbling readings (docs/elgato-protocol.md §9, PowerSource).
export const batteryUpdate = (
  reported: ReportedBattery,
  info: { level?: unknown; status?: unknown; currentBatteryVoltage?: unknown },
): BatteryDecision => {
  const attributes: BatteryUpdate = {
    batChargeLevel: toBatChargeLevel(info.level),
    batChargeState: toBatChargeState(info.status),
  };
  let pendingPercent: number | null = null;
  const previous = reported.batPercentRemaining;
  const percent = toMatterBatPercent(info.level);
  if (percent !== null && percent !== previous) {
    const immediate =
      previous === null ||
      attributes.batChargeLevel !== reported.batChargeLevel ||
      percent === 0 ||
      percent === MAX_BAT_PERCENT_REMAINING;
    const held = reported.pendingPercent ?? null;
    const confirmed =
      held !== null &&
      Math.abs(percent - held) < BAT_PERCENT_HYSTERESIS &&
      movedBy(previous, percent, BAT_PERCENT_HYSTERESIS);
    if (immediate || confirmed) attributes.batPercentRemaining = percent;
    else pendingPercent = percent;
  }
  const voltage = toMatterBatVoltage(info.currentBatteryVoltage);
  if (voltage !== null && movedBy(reported.batVoltage, voltage, BAT_VOLTAGE_HYSTERESIS_MV)) {
    attributes.batVoltage = voltage;
  }
  return { attributes, pendingPercent };
};
