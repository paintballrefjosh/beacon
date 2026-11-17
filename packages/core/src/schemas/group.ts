import { z } from 'zod';
import { fixtureIdSchema, groupIdSchema } from '../ids.js';
import { hexColorSchema, nameSchema } from './common.js';

/** An ordered set of fixtures; order drives effect phase spread (SPEC §4.4). */
export const groupSchema = z.object({
  id: groupIdSchema,
  number: z.number().int().min(1),
  name: nameSchema,
  color: hexColorSchema.optional(),
  fixtureIds: z.array(fixtureIdSchema).refine((ids) => new Set(ids).size === ids.length, {
    message: 'fixtureIds must be unique',
  }),
});
export type Group = z.infer<typeof groupSchema>;
