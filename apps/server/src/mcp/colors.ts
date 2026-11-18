import { BeaconError, linearRgbToLab } from '@beacon/core';
import type { ColorIntent } from '@beacon/core';

/** sRGB 0-255. Stage colours: a small, opinionated table that models how lights are specified. */
const NAMED: Readonly<Record<string, readonly [number, number, number]>> = {
  red: [255, 0, 0],
  'deep red': [200, 0, 0],
  crimson: [220, 20, 60],
  orange: [255, 110, 0],
  amber: [255, 170, 0],
  gold: [255, 200, 40],
  yellow: [255, 235, 0],
  lime: [140, 255, 0],
  green: [0, 255, 0],
  'deep green': [0, 160, 40],
  mint: [120, 255, 190],
  teal: [0, 190, 170],
  cyan: [0, 255, 255],
  'sky blue': [120, 190, 255],
  'light blue': [110, 160, 255],
  blue: [0, 0, 255],
  'royal blue': [20, 60, 255],
  'congo blue': [60, 0, 220],
  indigo: [75, 0, 200],
  navy: [0, 0, 120],
  violet: [140, 0, 255],
  purple: [160, 0, 220],
  lavender: [180, 140, 255],
  magenta: [255, 0, 255],
  pink: [255, 120, 190],
  'hot pink': [255, 20, 140],
  rose: [255, 40, 100],
  white: [255, 255, 255],
  'warm white': [255, 197, 143],
  'neutral white': [255, 228, 206],
  'cool white': [201, 226, 255],
  daylight: [235, 245, 255],
  tungsten: [255, 190, 120],
  candle: [255, 150, 50],
};

export const COLOR_NAMES: readonly string[] = Object.keys(NAMED);

export interface ParsedColor {
  /** sRGB 0-255. */
  rgb: readonly [number, number, number];
  /** What the caller asked for, for messages. */
  label: string;
  /** The colour intent the programmer stores (linear RGB, white boost for pale colours). */
  intent: ColorIntent;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function toIntent(rgb: readonly [number, number, number]): ColorIntent {
  const [r, g, b] = rgb.map((v) => srgbToLinear(v / 255)) as [number, number, number];
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  // Pale colours and whites look better on RGBW fixtures when the white emitter helps.
  const whiteBoost = max > 0 && min / max >= 0.4;
  return { r, g, b, whiteBoost };
}

const clampByte = (n: number): number => Math.max(0, Math.min(255, Math.round(n)));

function fail(input: string): never {
  throw BeaconError.validation(
    `Unknown colour "${input}". Use a name (e.g. ${['warm white', 'amber', 'blue', 'congo blue', 'lavender'].join(', ')}), a hex value like "#ff8800", or {"r":255,"g":128,"b":0} (0-255).`,
    [{ path: ['color'], message: `unknown colour "${input}"` }],
  );
}

/** Parse a colour given as a name, hex string, `rgb(r,g,b)` or `{r,g,b}` (0-255). */
export function parseColor(input: string | { r: number; g: number; b: number }): ParsedColor {
  if (typeof input !== 'string') {
    const rgb = [clampByte(input.r), clampByte(input.g), clampByte(input.b)] as const;
    return { rgb, label: `rgb(${rgb.join(', ')})`, intent: toIntent(rgb) };
  }
  const text = input.trim().toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
  const named = NAMED[text];
  if (named) return { rgb: named, label: text, intent: toIntent(named) };

  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text);
  if (hex) {
    let h = hex[1] as string;
    if (h.length === 3) h = [...h].map((c) => c + c).join('');
    const rgb = [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ] as const;
    return { rgb, label: `#${h}`, intent: toIntent(rgb) };
  }
  const fn = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(text);
  if (fn) {
    const rgb = [
      clampByte(Number(fn[1])),
      clampByte(Number(fn[2])),
      clampByte(Number(fn[3])),
    ] as const;
    return { rgb, label: `rgb(${rgb.join(', ')})`, intent: toIntent(rgb) };
  }
  return fail(input);
}

const LABS = Object.entries(NAMED).map(([name, rgb]) => ({
  name,
  lab: linearRgbToLab(...(rgb.map((v) => srgbToLinear(v / 255)) as [number, number, number])),
}));

const deltaE = (a: readonly number[], b: readonly number[]): number =>
  Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0), (a[2] ?? 0) - (b[2] ?? 0));

const hexOf = (rgb: readonly number[]): string =>
  `#${rgb.map((v) => clampByte(v).toString(16).padStart(2, '0')).join('')}`;

/**
 * A colour in words from sRGB-encoded 0..1 values (what the visual state reports): the
 * nearest table name, or "near <name> (#rrggbb)" when nothing is close.
 */
export function nameColor(color: { r: number; g: number; b: number }): string {
  const rgb = [color.r, color.g, color.b].map((v) => clampByte(v * 255));
  const lab = linearRgbToLab(
    ...(rgb.map((v) => srgbToLinear(v / 255)) as [number, number, number]),
  );
  let best = LABS[0] as (typeof LABS)[number];
  let bestDistance = Infinity;
  for (const entry of LABS) {
    const d = deltaE(lab, entry.lab);
    if (d < bestDistance) {
      best = entry;
      bestDistance = d;
    }
  }
  if (bestDistance <= 10) return best.name;
  return `near ${best.name} (${hexOf(rgb)})`;
}

/** The sRGB-encoded colour of a linear colour intent, for naming it. */
export function intentToSrgb(intent: { r: number; g: number; b: number }): {
  r: number;
  g: number;
  b: number;
} {
  return { r: linearToSrgb(intent.r), g: linearToSrgb(intent.g), b: linearToSrgb(intent.b) };
}
