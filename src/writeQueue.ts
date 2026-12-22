// One PUT in flight per light, later ones merged: the firmware serves one request at a time
// (docs/elgato-protocol.md §2).

import type { LightPatch, LightsResponse } from "./elgato/types.ts";

const SCENE_KEYS = ["id", "name", "numberOfSceneElements", "scene"] as const;

const stripScene = (patch: LightPatch): void => {
  for (const key of SCENE_KEYS) delete patch[key];
};

// `temperature` never travels with `hue`/`saturation`, and a color write destroys a scene
// (docs/elgato-protocol.md §8, §9).
export const mergePatch = (current: LightPatch, next: LightPatch): LightPatch => {
  // A scene body replaces everything; the device applies it as one unit.
  if (next.scene !== undefined) return { ...next };

  const merged: LightPatch = { ...current };
  if (next.hue !== undefined || next.saturation !== undefined) {
    delete merged.temperature;
    stripScene(merged);
  }
  if (next.temperature !== undefined) {
    delete merged.hue;
    delete merged.saturation;
    stripScene(merged);
  }
  return Object.assign(merged, next);
};

interface Waiter {
  resolve: (response: LightsResponse) => void;
  reject: (error: unknown) => void;
}

export class WriteQueue {
  #pending: LightPatch | undefined;
  #waiters: Waiter[] = [];
  #running: Promise<void> | undefined;
  readonly #write: (patch: LightPatch) => Promise<LightsResponse>;

  constructor(write: (patch: LightPatch) => Promise<LightsResponse>) {
    this.#write = write;
  }

  get idle(): boolean {
    return this.#pending === undefined && this.#running === undefined;
  }

  push(patch: LightPatch): Promise<LightsResponse> {
    this.#pending = this.#pending === undefined ? { ...patch } : mergePatch(this.#pending, patch);
    const promise = new Promise<LightsResponse>((resolve, reject) => {
      this.#waiters.push({ resolve, reject });
    });
    this.#running ??= this.#drain();
    return promise;
  }

  async settled(): Promise<void> {
    await this.#running;
  }

  async #drain(): Promise<void> {
    try {
      while (this.#pending !== undefined) {
        const patch = this.#pending;
        const waiters = this.#waiters;
        this.#pending = undefined;
        this.#waiters = [];
        try {
          const response = await this.#write(patch);
          for (const waiter of waiters) waiter.resolve(response);
        } catch (error) {
          for (const waiter of waiters) waiter.reject(error);
        }
      }
    } finally {
      this.#running = undefined;
    }
  }
}
