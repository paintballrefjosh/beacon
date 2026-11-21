import { parseCameraState } from './camera.js';
import type { CameraState } from './camera.js';

export type VizQuality = 'low' | 'high';

/** Per panel instance: what the visualizer remembers between sessions. */
export interface VizPrefs {
  labels: boolean;
  beams: boolean;
  quality: VizQuality;
  camera: CameraState | null;
  /** This viewer's haze choice; `null` follows the venue's setting. */
  haze: boolean | null;
}

export const DEFAULT_PREFS: VizPrefs = {
  labels: true,
  beams: true,
  quality: 'high',
  camera: null,
  haze: null,
};

const key = (panelId: string): string => `beacon.visualizer3d.${panelId}`;

/** Saved preferences (defaults when none, or when storage is blocked or corrupt). */
export function loadPrefs(panelId: string): VizPrefs {
  try {
    const raw = window.localStorage.getItem(key(panelId));
    if (!raw) return DEFAULT_PREFS;
    const value = JSON.parse(raw) as Partial<Record<keyof VizPrefs, unknown>>;
    return {
      labels: typeof value.labels === 'boolean' ? value.labels : DEFAULT_PREFS.labels,
      beams: typeof value.beams === 'boolean' ? value.beams : DEFAULT_PREFS.beams,
      quality: value.quality === 'low' ? 'low' : 'high',
      camera: parseCameraState(value.camera),
      haze: typeof value.haze === 'boolean' ? value.haze : null,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function savePrefs(panelId: string, prefs: VizPrefs): void {
  try {
    window.localStorage.setItem(key(panelId), JSON.stringify(prefs));
  } catch {
    // Storage is a convenience: private windows and blocked site data just forget.
  }
}
