import type { AppliedFixture } from './three/fixture-layer.js';

/**
 * Read-only view of what the 3D scene actually applied, for end-to-end tests and tooling
 * (`window.__beaconViz`). It exists only in development builds, or when the page was opened
 * with `?vizDebug` (remembered for the browser session), so a normal UI does not expose it.
 */
export interface VizDebugState {
  mode: 'live' | 'preview';
  fixtures: number;
  lit: number;
  quality: 'low' | 'high';
  beams: boolean;
  labels: boolean;
  /** Haze strength the beams are drawn with (0 = clear air). */
  haze: number;
  /** Gobo texture keys held, and those loaded. */
  gobos: { held: string[]; loaded: string[] };
  frames: number;
}

/** The room model as the scene holds it: loaded into three.js, and its box in file coordinates. */
export interface VizDebugRoom {
  loaded: boolean;
  name: string | null;
  bbox: { min: [number, number, number]; max: [number, number, number] } | null;
}

export interface VizDebugApi {
  /** Per fixture, sorted by number: the values applied to the three.js objects. */
  fixtures(): AppliedFixture[];
  state(): VizDebugState;
  /** The venue's room model (`loaded` once its glTF is in the scene). */
  room(): VizDebugRoom;
  /** The room objects (set pieces) in the scene: objects, meshes, name labels, triangles. */
  roomObjects(): { objects: number; meshes: number; labels: number; triangles: number };
  /** Draw synchronously. */
  renderNow(): void;
  /**
   * Render now and read the pixels under the floor spot of fixture `number`: `[r, g, b, a]`
   * (0..255), `null` when the fixture has no spot showing.
   */
  sampleFloorSpot(number: number): [number, number, number, number] | null;
  /** Client-space point of fixture `number` on screen (to click it), `null` when off screen. */
  screenPosition(number: number): { x: number; y: number } | null;
  /** Draw calls and triangles of the last frame. */
  stats(): { calls: number; triangles: number; frames: number };
}

const SESSION_KEY = 'beacon.vizDebug';

export function vizDebugEnabled(): boolean {
  if (import.meta.env.DEV) return true;
  try {
    if (new URLSearchParams(window.location.search).has('vizDebug')) {
      window.sessionStorage.setItem(SESSION_KEY, '1');
      return true;
    }
    return window.sessionStorage.getItem(SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

type DebugWindow = Window & { __beaconViz?: VizDebugApi };

/** Expose `api` as `window.__beaconViz` when enabled; returns the function that removes it. */
export function installVizDebug(api: VizDebugApi): () => void {
  if (!vizDebugEnabled()) return () => undefined;
  const target = window as DebugWindow;
  target.__beaconViz = api;
  return () => {
    if (target.__beaconViz === api) delete target.__beaconViz;
  };
}
