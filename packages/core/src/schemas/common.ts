import { z } from 'zod';

/** A normalized value in 0..1. */
export const normalizedSchema = z.number().min(0).max(1);

/** ISO-8601 timestamp string with offset, e.g. `2026-11-16T20:40:00.000Z`. */
export const timestampSchema = z.iso.datetime({ offset: true });

export const vec3Schema = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});
export type Vec3 = z.infer<typeof vec3Schema>;

/** Any JSON value. Used for opaque payloads (layouts, audit input, patch values). */
export const jsonValueSchema = z.json();
export type JsonValue = z.infer<typeof jsonValueSchema>;

/** `#rrggbb` colour. */
export const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'expected #rrggbb');

/** DMX universe number as used by Beacon (1-based). */
export const universeSchema = z.number().int().min(1).max(63999);

/** DMX start address / channel number within a universe (1-based). */
export const dmxAddressSchema = z.number().int().min(1).max(512);

export const nameSchema = z.string().trim().min(1).max(200);
