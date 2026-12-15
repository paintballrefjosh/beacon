import {
  attributeCategory,
  buildColorModel,
  colorOfAttributeValues,
  parseAttributeKey,
  refGives,
  wheelColorsOfModel,
} from '@beacon/core';
import type {
  AttributeValues,
  Fixture,
  FixtureMode,
  FixtureProfile,
  Preset,
  WheelColors,
} from '@beacon/core';
import { colorIntentHex } from './program-colors.js';

/** How many colors and how many pan/tilt dots a preset tile shows (more would not be readable). */
export const PREVIEW_MAX_COLORS = 4;
export const PREVIEW_MAX_DOTS = 4;

/** A pan/tilt target, both 0..1 (tilt 1 is up). */
export interface PreviewDot {
  pan: number;
  tilt: number;
}

/** The lowest and highest intensity the preset sets, 0..1. */
export interface PreviewLevel {
  min: number;
  max: number;
}

/** What a preset tile shows about the values the preset holds. */
export interface PresetPreview {
  /** Distinct colors as `#rrggbb`, in fixture order, at most {@link PREVIEW_MAX_COLORS}. */
  colors: string[];
  /** Distinct pan/tilt positions, at most {@link PREVIEW_MAX_DOTS}. */
  dots: PreviewDot[];
  /** Set when the preset holds intensity values. */
  level: PreviewLevel | null;
}

export const hasPreview = (preview: PresetPreview): boolean =>
  preview.colors.length > 0 || preview.dots.length > 0 || preview.level !== null;

/** One source of values: a fixture's own entry or a profile's fallback entry. */
interface Source {
  values: AttributeValues;
  profile: FixtureProfile | undefined;
  mode: FixtureMode | undefined;
  /** For ordering: the fixture number, or a large number for profile fallbacks. */
  order: number;
}

/** Wheel color tables per (profile, mode), so a pool of 100 presets builds each model once. */
const wheelCache = new WeakMap<FixtureMode, ReadonlyMap<string, WheelColors>>();

function wheelsOf(
  profile: FixtureProfile | undefined,
  mode: FixtureMode | undefined,
): ReadonlyMap<string, WheelColors> | undefined {
  if (!profile || !mode) return undefined;
  let wheels = wheelCache.get(mode);
  if (!wheels) {
    wheels = wheelColorsOfModel(buildColorModel(profile, mode.channels));
    wheelCache.set(mode, wheels);
  }
  return wheels;
}

/** The color of a wheel capability value (`Color1 = "Red"`), from the profile's wheel slot. */
function capabilityColor(
  profile: FixtureProfile | undefined,
  mode: FixtureMode | undefined,
  key: string,
  capabilityId: string,
): string | null {
  if (!profile || !mode) return null;
  const { attribute, cell } = parseAttributeKey(key);
  const channel =
    mode.channels.find((c) => c.attribute === attribute && c.cell === cell) ??
    mode.channels.find((c) => c.attribute === attribute);
  const cap = channel?.capabilities?.find((c) => c.id === capabilityId);
  if (!cap || cap.wheelId === undefined || cap.slotIndex === undefined) return null;
  const slot = profile.wheels?.find((w) => w.id === cap.wheelId)?.slots[cap.slotIndex];
  if (slot?.color) return slot.color.toLowerCase();
  return cap.kind === 'open' ? '#ffffff' : null;
}

const hex2 = (n: number) =>
  Math.round(Math.min(1, Math.max(0, n)) * 255)
    .toString(16)
    .padStart(2, '0');

/** The color one source's values show, as `#rrggbb`, or `null` when they hold no color. */
function sourceColor(source: Source): string | null {
  const raw: Record<string, number> = {};
  for (const [key, value] of Object.entries(source.values)) {
    if (attributeCategory(parseAttributeKey(key).attribute) !== 'Color') continue;
    if (value.kind === 'color') return colorIntentHex(value.color);
    if (value.kind === 'capability') {
      const color = capabilityColor(source.profile, source.mode, key, value.id);
      if (color) return color;
    } else if (value.kind === 'raw') raw[key] = value.value;
  }
  const color = colorOfAttributeValues(raw, wheelsOf(source.profile, source.mode));
  return color ? `#${hex2(color.r)}${hex2(color.g)}${hex2(color.b)}` : null;
}

/** The pan/tilt a source sets; the axis it does not set stays centered. */
function sourceDot(values: AttributeValues): PreviewDot | null {
  const pan = values['Pan'];
  const tilt = values['Tilt'];
  const p = pan?.kind === 'raw' ? pan.value : null;
  const t = tilt?.kind === 'raw' ? tilt.value : null;
  if (p === null && t === null) return null;
  return { pan: p ?? 0.5, tilt: t ?? 0.5 };
}

/** The intensities a source sets (every `Dimmer` cell). */
function sourceLevels(values: AttributeValues): number[] {
  const out: number[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (value.kind === 'raw' && parseAttributeKey(key).attribute === 'Dimmer')
      out.push(value.value);
  }
  return out;
}

/**
 * What a preset tile previews (SPEC 4.6): the colors, the pan/tilt positions and the intensity
 * range of the values the preset holds. Colors use the visualizer's rules (emitters mix with
 * the same primaries, CMY subtracts, a wheel shows its slot color) at full intensity, so a color
 * preset never depends on a dimmer. A preset with none of these has an empty preview.
 *
 * `fixtures` and `profiles` give the wheel tables and the mode of each fixture; a fixture that
 * no longer exists still previews its emitter and color values.
 */
export function presetPreview(
  preset: Pick<Preset, 'values'>,
  fixtures: ReadonlyMap<string, Fixture>,
  profiles: ReadonlyMap<string, FixtureProfile>,
): PresetPreview {
  const sources: Source[] = [];
  for (const [fixtureId, values] of Object.entries(preset.values.byFixture)) {
    const fixture = fixtures.get(fixtureId);
    const profile = fixture ? profiles.get(fixture.profileId) : undefined;
    const mode = profile?.modes.find((m) => m.id === fixture?.modeId);
    sources.push({ values, profile, mode, order: fixture?.number ?? Number.MAX_SAFE_INTEGER });
  }
  sources.sort((a, b) => a.order - b.order);
  for (const [profileId, values] of Object.entries(preset.values.byProfile)) {
    const profile = profiles.get(profileId);
    sources.push({ values, profile, mode: profile?.modes[0], order: Number.MAX_SAFE_INTEGER });
  }

  const colors: string[] = [];
  const dots: PreviewDot[] = [];
  const seenDots = new Set<string>();
  let level: PreviewLevel | null = null;
  for (const source of sources) {
    if (colors.length < PREVIEW_MAX_COLORS) {
      const color = sourceColor(source);
      if (color && !colors.includes(color)) colors.push(color);
    }
    if (dots.length < PREVIEW_MAX_DOTS) {
      const dot = sourceDot(source.values);
      // Positions closer than 2% of the range are the same dot.
      const id = dot ? `${Math.round(dot.pan * 50)}:${Math.round(dot.tilt * 50)}` : '';
      if (dot && !seenDots.has(id)) {
        seenDots.add(id);
        dots.push(dot);
      }
    }
    for (const value of sourceLevels(source.values)) {
      level = level
        ? { min: Math.min(level.min, value), max: Math.max(level.max, value) }
        : { min: value, max: value };
    }
  }
  return { colors, dots, level };
}

/**
 * A CSS background for a split swatch: hard-edged stripes of the colors, left to right. One
 * color is a flat fill.
 */
export function splitSwatchBackground(colors: readonly string[]): string {
  const first = colors[0];
  if (first === undefined) return 'transparent';
  if (colors.length === 1) return first;
  const step = 100 / colors.length;
  const stops = colors.map((c, i) => `${c} ${i * step}% ${(i + 1) * step}%`);
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

const isColorKey = (key: string): boolean =>
  attributeCategory(parseAttributeKey(key).attribute) === 'Color';

/**
 * The color one fixture's held values make, as `#rrggbb` (the color picker's readback, SPEC
 * §4.5), or `null` when they hold no color. Colors are stored as channel values, so this mixes
 * them like a preset tile does; the color values of a preset the fixture references come first
 * and the fixture's own color values lay over them (as in playback).
 */
export function heldColor(
  values: AttributeValues | undefined,
  fixture: Fixture | undefined,
  profiles: ReadonlyMap<string, FixtureProfile>,
  presets: ReadonlyMap<string, Pick<Preset, 'values'>>,
): string | null {
  if (!values) return null;
  const merged: AttributeValues = {};
  for (const value of Object.values(values)) {
    if (value.kind !== 'preset') continue;
    const preset = presets.get(value.presetId);
    const own =
      (fixture && preset?.values.byFixture[fixture.id]) ??
      (fixture && preset?.values.byProfile[fixture.profileId]);
    for (const [key, v] of Object.entries(own ?? {})) {
      if (v.kind !== 'preset' && isColorKey(key) && refGives(value, 'Color')) merged[key] = v;
    }
  }
  for (const [key, value] of Object.entries(values)) {
    if (value.kind !== 'preset' && isColorKey(key)) merged[key] = value;
  }
  if (Object.keys(merged).length === 0) return null;
  const profile = fixture ? profiles.get(fixture.profileId) : undefined;
  const mode = profile?.modes.find((m) => m.id === fixture?.modeId);
  return sourceColor({ values: merged, profile, mode, order: 0 });
}

/**
 * Whether a preset has values for at least one of the fixtures (their own, or their type's), so
 * applying it would change something (SPEC §4.6). With no fixtures, every preset fits, and so
 * does one with effects.
 */
export function presetFits(
  preset: Pick<Preset, 'values' | 'effects'>,
  fixtureIds: readonly string[],
  fixtures: ReadonlyMap<string, Pick<Fixture, 'profileId'>>,
): boolean {
  // An FX preset brings its effects whatever its values.
  if (fixtureIds.length === 0 || (preset.effects?.length ?? 0) > 0) return true;
  return fixtureIds.some((id) => {
    if (id in preset.values.byFixture) return true;
    const profileId = fixtures.get(id)?.profileId;
    return profileId !== undefined && profileId in preset.values.byProfile;
  });
}
