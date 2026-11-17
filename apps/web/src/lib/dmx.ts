export const DMX_CHANNELS = 512;

export type ValueMode = 'raw' | 'percent';

/** Format a DMX slot value for display: `0-255` or a rounded percentage. */
export function formatDmxValue(value: number, mode: ValueMode): string {
  return mode === 'percent' ? `${Math.round((value / 255) * 100)}%` : String(value);
}

/** How full the level bar of a cell is (0-100). Tiny non-zero values stay visible. */
export function dmxFillPercent(value: number): number {
  if (value <= 0) return 0;
  return Math.max(6, Math.round((value / 255) * 100));
}
