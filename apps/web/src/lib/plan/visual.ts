import type { FixtureProfile, FixtureStateEvent } from '@beacon/core';

/**
 * How the 2D plan turns the per-fixture visual summary of the server (`state:fixtures`, cue
 * state previews; SPEC §5.4, §9.4) into pixels. Everything here is pure.
 *
 * - **Intensity** drives how strongly the body is filled with the fixture colour
 *   ({@link intensityToAlpha}) and how big and strong the glow around it is
 *   ({@link intensityToGlow}). Both follow a gamma-2 curve, because a 10 % dimmer already looks
 *   clearly lit to the eye. A fixture below {@link DARK_BELOW} (about one DMX step) is dark: it
 *   keeps its outline and neutral body, so it stays visible on the plan.
 * - **Colour** is the server's colour at full intensity (sRGB, 0..1). It is not multiplied by
 *   intensity; the alpha does that.
 * - **Beam** (moving heads): see {@link beamOf}.
 */

/**
 * One entry of a `state:fixtures` event or a cue state preview. Besides intensity, colour, pan
 * and tilt it carries the beam fields the server derives (`zoom`, `strobeHz`, `shutterClosed`,
 * `gobo`, `prism`, `iris`; see `fixtureVisualState` in `@beacon/core`), absent at their defaults.
 */
export type VisualInput = FixtureStateEvent['fixtures'][number];

/** Intensities below this (a little under one DMX step of 8 bit) count as dark. */
export const DARK_BELOW = 0.002;

/** Pan and tilt ranges assumed when the profile does not state them (typical moving head). */
export const DEFAULT_PAN_RANGE_DEG = 540;
export const DEFAULT_TILT_RANGE_DEG = 270;

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Opacity (0..1) of the colour fill over the fixture body for an intensity (0 when dark). */
export function intensityToAlpha(intensity: number): number {
  const value = clamp01(intensity);
  return value < DARK_BELOW ? 0 : Math.sqrt(value);
}

/** Glow strength 0..1 for an intensity: it scales the halo radius and opacity (0 when dark). */
export function intensityToGlow(intensity: number): number {
  const value = clamp01(intensity);
  return value < DARK_BELOW ? 0 : Math.pow(value, 1.5);
}

/** `rgb(r, g, b)` for sRGB components in 0..1. */
export function colorToCss(color: { r: number; g: number; b: number }): string {
  const byte = (v: number) => Math.round(clamp01(v) * 255);
  return `rgb(${byte(color.r)}, ${byte(color.g)}, ${byte(color.b)})`;
}

/** `#rrggbb` for sRGB components in 0..1 (data attributes and tests). */
export function colorToHex(color: { r: number; g: number; b: number }): string {
  const byte = (v: number) =>
    Math.round(clamp01(v) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${byte(color.r)}${byte(color.g)}${byte(color.b)}`;
}

/** What the canvas needs to draw one fixture; computed once per received value, not per frame. */
export interface FixtureLook {
  /** 0..1 as the server reports it. */
  intensity: number;
  /** `rgb(...)`, the colour at full intensity. */
  css: string;
  /** `#rrggbb` of the same colour. */
  hex: string;
  /** Fill opacity of the body, 0 when the fixture is dark. */
  alpha: number;
  /** Halo strength, 0 when the fixture is dark. */
  glow: number;
  /** Normalized pan / tilt, `null` for fixtures without them. */
  pan: number | null;
  tilt: number | null;
  /** Normalized zoom, `null` when unknown (the summary does not state it). */
  zoom: number | null;
  /** Strobe rate in Hz, 0 for a steady beam. */
  strobeHz: number;
  /** A closed shutter: the fixture emits nothing whatever its intensity. */
  shutterClosed: boolean;
  /** The selected gobo wheel slot (with its rotation), `null` for an open beam. */
  gobo: GoboLook | null;
  /** A prism is in the beam. */
  prism: boolean;
  /** Iris closed fraction 0..1 (0 open). */
  iris: number;
}

/** The gobo of a look: which wheel slot, and its rotation (indexed degrees and / or spin). */
export interface GoboLook {
  wheelId: string;
  slotIndex: number;
  rotationDeg: number;
  /** Continuous rotation in turns per second (signed), 0 when indexed. */
  spinHz: number;
}

/** A fixture is dark when it emits nothing: no intensity, or a black colour. */
export function isDark(look: Pick<FixtureLook, 'alpha'>): boolean {
  return look.alpha <= 0;
}

/** The {@link FixtureLook} of a visual summary. A black colour emits nothing, so it is dark. */
export function lookOf(visual: VisualInput): FixtureLook {
  const { color } = visual;
  const black = color.r < DARK_BELOW && color.g < DARK_BELOW && color.b < DARK_BELOW;
  const intensity = black ? 0 : visual.intensity;
  return {
    intensity: visual.intensity,
    css: colorToCss(color),
    hex: colorToHex(color),
    alpha: intensityToAlpha(intensity),
    glow: intensityToGlow(intensity),
    pan: visual.pan ?? null,
    tilt: visual.tilt ?? null,
    zoom: visual.zoom ?? null,
    strobeHz: visual.strobeHz ?? 0,
    shutterClosed: visual.shutterClosed ?? false,
    gobo: visual.gobo
      ? {
          wheelId: visual.gobo.wheelId,
          slotIndex: visual.gobo.slotIndex,
          rotationDeg: visual.gobo.rotationDeg ?? 0,
          spinHz: visual.gobo.spinHz ?? 0,
        }
      : null,
    prism: visual.prism ?? false,
    iris: visual.iris ?? 0,
  };
}

/** Pan and tilt travel in degrees. */
export interface BeamRanges {
  panRangeDeg: number;
  tiltRangeDeg: number;
}

const positive = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

/** `physical.panRangeDeg` / `tiltRangeDeg` of the profile, else 540° / 270°. */
export function beamRanges(profile: FixtureProfile | undefined): BeamRanges {
  return {
    panRangeDeg: positive(profile?.physical?.panRangeDeg, DEFAULT_PAN_RANGE_DEG),
    tiltRangeDeg: positive(profile?.physical?.tiltRangeDeg, DEFAULT_TILT_RANGE_DEG),
  };
}

/** Where a moving head points on the plan. */
export interface Beam {
  /**
   * Direction as a yaw in degrees, in the same convention as the fixture rotation (0 points at
   * the audience, positive turns counter-clockwise on the plan).
   */
  angleDeg: number;
  /** How far the beam reaches from the fixture, 0 (straight down) .. 1 (horizontal). */
  reach: number;
}

/**
 * The 2D projection of a moving head's pan and tilt.
 *
 * The plan is top-down and has no mounting model, so this is deliberately simple:
 * - pan 0.5 points along the fixture's rotation (`yawDeg`); the rest turns it by
 *   `(pan - 0.5) * panRangeDeg`, positive in the direction positive yaw turns;
 * - tilt 0.5 points the beam straight down (nothing to see from above); the offset
 *   `(tilt - 0.5) * tiltRangeDeg` leans it away from vertical, with `reach = sin(offset)`
 *   (capped at the horizontal, 90°). A negative offset leans to the opposite side, so the
 *   indicator flips by 180°.
 *
 * A missing tilt is treated as half way out, a missing pan as centred. Returns `null` for a
 * fixture without pan and tilt.
 */
export function beamOf(
  look: Pick<FixtureLook, 'pan' | 'tilt'>,
  yawDeg: number,
  ranges: BeamRanges,
): Beam | null {
  if (look.pan === null && look.tilt === null) return null;
  const panDeg = ((look.pan ?? 0.5) - 0.5) * ranges.panRangeDeg;
  let angle = yawDeg + panDeg;
  let reach = 0.5;
  if (look.tilt !== null) {
    const tiltDeg = (look.tilt - 0.5) * ranges.tiltRangeDeg;
    reach = Math.sin((Math.min(Math.abs(tiltDeg), 90) * Math.PI) / 180);
    if (tiltDeg < 0) angle += 180;
  }
  return { angleDeg: ((angle % 360) + 360) % 360, reach };
}
