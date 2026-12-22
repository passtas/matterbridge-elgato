// The strip cannot list scenes and an off destroys one, so the last scene seen is cached and
// replayed (docs/elgato-protocol.md §8).

import type { SceneLightState } from "../elgato/types.ts";

export interface SceneStore {
  load(serial: string): SceneLightState | undefined;
  save(serial: string, scene: SceneLightState): void;
}

export const sceneToPatch = (scene: SceneLightState): SceneLightState => ({
  on: 1,
  id: scene.id,
  name: scene.name,
  brightness: scene.brightness ?? 100,
  numberOfSceneElements: scene.scene.length,
  scene: scene.scene,
});

// Everything `sceneToPatch` sends except `on`.
export const sameScene = (a: SceneLightState, b: SceneLightState): boolean =>
  a.id === b.id &&
  a.name === b.name &&
  a.brightness === b.brightness &&
  JSON.stringify(a.scene) === JSON.stringify(b.scene);
