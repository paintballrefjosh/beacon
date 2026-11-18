import type { AttributeValue, AttributeValues, ColorIntent, Preset } from '@beacon/core';

/** Linear light (0..1) to an sRGB byte (0..255). */
function toSrgbByte(linear: number): number {
  const l = Math.min(1, Math.max(0, linear));
  const s = l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, s)) * 255);
}

const hex = (n: number) => n.toString(16).padStart(2, '0');

/** `#rrggbb` for a colour intent (linear RGB), for swatches. */
export function colorIntentHex(color: Pick<ColorIntent, 'r' | 'g' | 'b'>): string {
  return `#${hex(toSrgbByte(color.r))}${hex(toSrgbByte(color.g))}${hex(toSrgbByte(color.b))}`;
}

/** A swatch colour from one fixture's attribute values, or `null` when they carry no colour. */
export function swatchFromValues(values: AttributeValues): string | null {
  for (const value of Object.values(values)) {
    if (value.kind === 'color') return colorIntentHex(value.color);
  }
  const channel = (name: string): number | null => {
    const value: AttributeValue | undefined = values[name];
    return value?.kind === 'raw' ? value.value : null;
  };
  const r = channel('ColorAdd_R');
  const g = channel('ColorAdd_G');
  const b = channel('ColorAdd_B');
  if (r === null && g === null && b === null) return null;
  return colorIntentHex({ r: r ?? 0, g: g ?? 0, b: b ?? 0 });
}

/**
 * The swatch of a preset tile: the colour of the first fixture (then the first profile) that has
 * one. `null` for presets with no colour value (intensity, position, beam).
 */
export function presetSwatch(preset: Pick<Preset, 'values'>): string | null {
  for (const values of Object.values(preset.values.byFixture)) {
    const swatch = swatchFromValues(values);
    if (swatch) return swatch;
  }
  for (const values of Object.values(preset.values.byProfile)) {
    const swatch = swatchFromValues(values);
    if (swatch) return swatch;
  }
  return null;
}
