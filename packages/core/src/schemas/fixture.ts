import { z } from 'zod';
import { fixtureIdSchema, fixtureModeIdSchema, fixtureProfileIdSchema } from '../ids.js';
import { dmxAddressSchema, nameSchema, universeSchema, vec3Schema } from './common.js';

export const DIMMER_CURVES = ['linear', 'square', 's-curve', 'custom'] as const;
export const dimmerCurveSchema = z.enum(DIMMER_CURVES);

export const patchSchema = z.object({
  universe: universeSchema,
  /** First DMX address (1..512). The fixture must fit: address + footprint - 1 <= 512. */
  address: dmxAddressSchema,
});
export type Patch = z.infer<typeof patchSchema>;

const ZERO = { x: 0, y: 0, z: 0 };

/** A patched instance of a fixture profile (SPEC §4.3). */
export const fixtureSchema = z.object({
  id: fixtureIdSchema,
  /** User-facing fixture number, e.g. 101. */
  number: z.number().int().min(1),
  name: nameSchema,
  profileId: fixtureProfileIdSchema,
  modeId: fixtureModeIdSchema,
  /** `null` means unpatched. */
  patch: patchSchema.nullable().default(null),
  /** Meters, venue coordinate system (z = height). */
  position: vec3Schema.default(ZERO),
  /** Degrees. */
  rotation: vec3Schema.default(ZERO),
  invertPan: z.boolean().default(false),
  invertTilt: z.boolean().default(false),
  swapPanTilt: z.boolean().default(false),
  panOffsetDeg: z.number().default(0),
  tiltOffsetDeg: z.number().default(0),
  dimmerCurve: dimmerCurveSchema.default('linear'),
  notes: z.string().max(2000).optional(),
  tags: z.array(z.string().min(1).max(50)).optional(),
});
export type Fixture = z.infer<typeof fixtureSchema>;

/** Highest DMX address a fixture with `footprint` channels would occupy, or null if unpatched. */
export function patchEndAddress(patch: Patch | null, footprint: number): number | null {
  return patch ? patch.address + footprint - 1 : null;
}

/** Whether a patch with the given footprint runs past DMX address 512. */
export function patchOverflows(patch: Patch, footprint: number): boolean {
  return patch.address + footprint - 1 > 512;
}
