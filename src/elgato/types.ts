// Wire types, verified live (docs/elgato-protocol.md §3, §4).

export interface AccessoryInfo {
  productName: string;
  hardwareBoardType: number;
  // `"1"` on verified devices, a number in prior art.
  hardwareRevision: string | number;
  macAddress: string;
  firmwareBuildNumber: number;
  firmwareVersion: string;
  serialNumber: string;
  // May be `""` on some firmwares.
  displayName: string;
  features: string[];
  "wifi-info"?: { ssid: string; frequencyMHz: number; rssi: number };
}

export interface SceneElement {
  hue: number;
  saturation: number;
  brightness: number;
  durationMs: number;
  transitionMs: number;
}

// Schemas 4a, 4b and 4c share this type; a Strip flips between 4b and 4c at runtime.
export interface LightState {
  // 0/1, never a JSON boolean.
  on: number;
  brightness?: number;
  temperature?: number; // mireds
  hue?: number; // degrees, float
  saturation?: number; // percent, float
  id?: string;
  name?: string;
  numberOfSceneElements?: number;
  scene?: SceneElement[];
}

export type SceneLightState = LightState & {
  id: string;
  name: string;
  numberOfSceneElements: number;
  scene: SceneElement[];
};

export interface LightsResponse {
  numberOfLights: number;
  lights: LightState[];
}

export interface LightsSettings {
  powerOnBehavior: number;
  powerOnBrightness?: number;
  powerOnTemperature?: number;
  powerOnHue?: number;
  powerOnSaturation?: number;
  switchOnDurationMs: number;
  switchOffDurationMs: number;
  colorChangeDurationMs: number;
  // Key Light Mini only, never written. `disableWifi: 1` drops it off Wi-Fi on low battery (#2).
  battery?: {
    energySaving: {
      enable: number;
      minimumBatteryLevel: number;
      disableWifi: number;
      adjustBrightness: { enable: number; brightness: number };
    };
    bypass: number;
  };
}

// Field meanings: docs/elgato-protocol.md §3, Key Light Mini.
export interface BatteryInfo {
  powerSource: number;
  level: number;
  status: number;
  currentBatteryVoltage: number;
  inputChargeVoltage: number;
  inputChargeCurrent: number;
}

// Partial bodies are the intended usage (docs/elgato-protocol.md §5).
export type LightPatch = Partial<LightState>;

export interface ElgatoErrorBody {
  errors: { message: string; code: number }[];
}

export type LightCapability = "ct" | "color";

export interface DiscoveredService {
  instanceName: string;
  host: string;
  hostname?: string;
  port: number;
  txt: {
    // Neither a reliable MAC nor a stable key (docs/elgato-protocol.md §1).
    id?: string;
    md?: string;
    // Same value as `hardwareBoardType`.
    dt?: string;
    mf?: string;
    pv?: string;
    // MK.2 only (elgato/unsupported.ts).
    tls?: string;
  };
}
