import { z } from 'zod';
import { normalizedSchema } from './common.js';

/**
 * A colour request resolved per fixture by the colour engine (SPEC §4.5): linear RGB 0..1
 * plus an optional saturation-preserving white boost.
 */
export const colorIntentSchema = z.object({
  r: normalizedSchema,
  g: normalizedSchema,
  b: normalizedSchema,
  whiteBoost: z.boolean().default(false),
});
export type ColorIntent = z.infer<typeof colorIntentSchema>;
