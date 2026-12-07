import type { ColorIntent } from '@beacon/core';

// Color picker maths for the programmer's color section. The UI works in sRGB bytes (what
// people see and type); commands carry linear RGB intents (SPEC §4.5).

const clampByte = (n: number): number => Math.min(255, Math.max(0, Math.round(n)));

/** An sRGB byte (0..255) to linear light (0..1). */
export function srgbByteToLinear(byte: number): number {
  const s = Math.min(255, Math.max(0, byte)) / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** Linear light (0..1) to an sRGB byte. */
export function linearToSrgbByte(linear: number): number {
  const l = Math.min(1, Math.max(0, linear));
  const s = l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  return clampByte(s * 255);
}

export type Rgb = readonly [number, number, number];

/** The linear color intent (without white boost) for sRGB bytes. */
export function intentFromSrgb([r, g, b]: Rgb): Pick<ColorIntent, 'r' | 'g' | 'b'> {
  return { r: srgbByteToLinear(r), g: srgbByteToLinear(g), b: srgbByteToLinear(b) };
}

/** The sRGB bytes of a linear color intent. */
export function srgbOfIntent(color: Pick<ColorIntent, 'r' | 'g' | 'b'>): Rgb {
  return [linearToSrgbByte(color.r), linearToSrgbByte(color.g), linearToSrgbByte(color.b)];
}

export function rgbToHex([r, g, b]: Rgb): string {
  const hex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** `#rrggbb` (or `#rgb`) to sRGB bytes, or `null` when it is not a hex color. */
export function parseHex(text: string): Rgb | null {
  const match = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(text.trim());
  const digits = match?.[1];
  if (!digits) return null;
  const full = digits.length === 3 ? [...digits].map((d) => d + d).join('') : digits;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

export interface Hsv {
  /** Degrees, 0..360. */
  h: number;
  /** 0..1 */
  s: number;
  /** 0..1 */
  v: number;
}

const SECTORS: readonly ((c: number, x: number) => [number, number, number])[] = [
  (c, x) => [c, x, 0],
  (c, x) => [x, c, 0],
  (c, x) => [0, c, x],
  (c, x) => [0, x, c],
  (c, x) => [x, 0, c],
  (c, x) => [c, 0, x],
];

/** HSV to sRGB bytes. */
export function hsvToRgb({ h, s, v }: Hsv): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = v - c;
  const [r, g, b] = (SECTORS[Math.floor(hue / 60) % 6] ?? SECTORS[0]!)(c, x);
  return [clampByte((r + m) * 255), clampByte((g + m) * 255), clampByte((b + m) * 255)];
}

/** sRGB bytes to HSV (hue 0 for greys). */
export function rgbToHsv([r, g, b]: Rgb): Hsv {
  const [R, G, B] = [r / 255, g / 255, b / 255] as const;
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === R) h = 60 * (((G - B) / d + 6) % 6);
    else if (max === G) h = 60 * ((B - R) / d + 2);
    else h = 60 * ((R - G) / d + 4);
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

/** Gel-like swatches for quick color picks (sRGB hex); `key` names them in the translations. */
export const COLOR_SWATCHES = [
  { key: 'white', hex: '#ffffff' },
  { key: 'warmWhite', hex: '#ffd9a0' },
  { key: 'straw', hex: '#ffe9a8' },
  { key: 'amber', hex: '#ff9a1f' },
  { key: 'red', hex: '#ff0000' },
  { key: 'pink', hex: '#ff7fb0' },
  { key: 'magenta', hex: '#ff00cc' },
  { key: 'lavender', hex: '#b69cff' },
  { key: 'blue', hex: '#1f3cff' },
  { key: 'congo', hex: '#3a0ca3' },
  { key: 'lightBlue', hex: '#69b7ff' },
  { key: 'cyan', hex: '#00e5ff' },
  { key: 'green', hex: '#18d33a' },
  { key: 'lime', hex: '#b7ff2a' },
] as const;

/** The picker's HSV for a held color; greys and black keep the hue the picker was on. */
export function followHsv(was: Hsv, rgb: Rgb): Hsv {
  const next = rgbToHsv(rgb);
  return { h: next.s === 0 || next.v === 0 ? was.h : next.h, s: next.s, v: next.v };
}
