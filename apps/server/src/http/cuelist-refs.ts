import {
  BeaconError,
  CUE_NUMBER_PATTERN,
  cueIdSchema,
  cueNumberToHundredths,
  cuelistIdSchema,
} from '@beacon/core';
import type { CueRecord, CuelistId } from '@beacon/core';
import { z } from 'zod';
import type { ProgramReader } from '../catalog/program.js';

// Addresses name a cuelist or a cue by its id or by the number people see. An id is a UUID, so
// the two never look alike.

const cuelistRefSchema = z
  .union([cuelistIdSchema, z.string().regex(/^[1-9]\d{0,8}$/)])
  .describe('Id or number of the cuelist');
const cueRefSchema = z
  .union([cueIdSchema, z.string().regex(CUE_NUMBER_PATTERN)])
  .describe('Id or number of the cue, such as 2.5');

export const cuelistParams = z.object({ id: cuelistRefSchema });
export const cueParams = z.object({ id: cuelistRefSchema, cueId: cueRefSchema });

/** The id of the cuelist an address names. */
export function cuelistIdOf(program: ProgramReader, ref: string): CuelistId {
  const found = /^\d+$/.test(ref)
    ? program.cuelists().find((list) => list.number === Number(ref))
    : program.cuelist(ref);
  if (!found) throw BeaconError.notFound('Cuelist not found', { cuelist: ref });
  return found.id;
}

/** The cue an address names; it must be in that cuelist. */
export function cueOf(program: ProgramReader, ref: { id: string; cueId: string }): CueRecord {
  const cuelistId = cuelistIdOf(program, ref.id);
  let cue: CueRecord | undefined;
  if (CUE_NUMBER_PATTERN.test(ref.cueId)) {
    const wanted = cueNumberToHundredths(ref.cueId);
    cue = program.cues(cuelistId).find((c) => cueNumberToHundredths(c.number) === wanted);
  } else cue = program.cue(ref.cueId);
  if (cue?.cuelistId !== cuelistId) {
    throw BeaconError.notFound('Cue not found in this cuelist', { cuelistId, cue: ref.cueId });
  }
  return cue;
}
