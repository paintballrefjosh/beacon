import { attributeCategory } from '@beacon/core';
import type { Fixture, FixtureProfile, PlanLabelMode } from '@beacon/core';

/** What a fixture looks like on the plan. */
export type GlyphKind = 'par' | 'moving' | 'bar';

export interface Glyph {
  kind: GlyphKind;
  /** Segments of a bar (`cells`), otherwise 1. */
  cells: number;
  /** Diameter (par, moving head) or length (bar) in meters. */
  sizeM: number;
  /** Bar thickness in meters. */
  widthM: number;
}

export const DEFAULT_PAR_M = 0.3;
export const DEFAULT_MOVING_M = 0.38;
const BAR_CELL_M = 0.12;

const finitePositive = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

/**
 * Physical footprint in meters when the profile states one (`physical.widthMm`, `lengthMm`,
 * `depthMm` or `diameterMm`), read defensively because profiles from older libraries do not
 * carry dimensions.
 */
export function physicalFootprintM(
  profile: FixtureProfile | undefined,
): { length: number; width: number } | undefined {
  const physical = profile?.physical as Record<string, unknown> | undefined;
  if (!physical) return undefined;
  const length = finitePositive(
    physical['lengthMm'] ?? physical['widthMm'] ?? physical['diameterMm'],
  );
  const width = finitePositive(
    physical['depthMm'] ?? physical['diameterMm'] ?? physical['widthMm'],
  );
  if (length === undefined || width === undefined) return undefined;
  return { length: length / 1000, width: width / 1000 };
}

/**
 * Pick the glyph for a fixture from its profile: a mode with Pan/Tilt channels is a moving
 * head, one with several cells is a bar or strip, everything else a round par or wash.
 */
export function glyphFor(
  fixture: Pick<Fixture, 'modeId'>,
  profile: FixtureProfile | undefined,
): Glyph {
  const mode = profile?.modes.find((m) => m.id === fixture.modeId) ?? profile?.modes[0];
  const footprint = physicalFootprintM(profile);
  const hasPanTilt = mode?.channels.some((c) => {
    return attributeCategory(c.attribute) === 'Position' && /^(Pan|Tilt)/.test(c.attribute);
  });
  if (hasPanTilt) {
    return {
      kind: 'moving',
      cells: 1,
      sizeM: footprint ? Math.max(footprint.length, footprint.width) : DEFAULT_MOVING_M,
      widthM: DEFAULT_MOVING_M,
    };
  }
  const cells = mode?.cells?.length ?? 0;
  if (cells > 1) {
    const length = footprint ? footprint.length : Math.min(2, Math.max(0.5, cells * BAR_CELL_M));
    return { kind: 'bar', cells, sizeM: length, widthM: footprint ? footprint.width : 0.12 };
  }
  const size = footprint ? Math.max(footprint.length, footprint.width) : DEFAULT_PAR_M;
  return { kind: 'par', cells: 1, sizeM: size, widthM: size };
}

/**
 * The text drawn under a fixture: its number and/or name as the label mode says, then its
 * intensity in percent when asked for and known (`intensity` 0..1, `null` when there is no look).
 */
export function labelFor(
  fixture: Pick<Fixture, 'number' | 'name'>,
  mode: PlanLabelMode,
  intensity: number | null = null,
): string {
  const parts: string[] = [];
  if (mode === 'number' || mode === 'both') parts.push(String(fixture.number));
  if (mode === 'name' || mode === 'both') parts.push(fixture.name);
  if (intensity !== null) parts.push(`${Math.round(intensity * 100)}%`);
  return parts.join(' ');
}

/** A fixture that was never positioned: every coordinate is still the default 0. */
export function isUnplaced(fixture: Pick<Fixture, 'position'>): boolean {
  const { x, y, z } = fixture.position;
  return x === 0 && y === 0 && z === 0;
}
