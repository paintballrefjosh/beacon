import { fixtureProfileSchema } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { z } from 'zod';
import { ImportError } from './types.js';

export const NATIVE_FORMAT = 'beacon-fixture';
export const NATIVE_VERSION = 1;

/** Versioned envelope around a core `FixtureProfile`. */
export const nativeFixtureSchema = z.object({
  format: z.literal(NATIVE_FORMAT),
  version: z.literal(NATIVE_VERSION),
  profile: fixtureProfileSchema,
});
export type NativeFixture = z.infer<typeof nativeFixtureSchema>;

/** Wrap and validate a profile. Throws `ImportError` when the profile is invalid. */
export function toNative(profile: FixtureProfile): NativeFixture {
  const parsed = nativeFixtureSchema.safeParse({
    format: NATIVE_FORMAT,
    version: NATIVE_VERSION,
    profile,
  });
  if (!parsed.success) {
    throw new ImportError(`invalid fixture profile: ${formatIssues(parsed.error)}`);
  }
  return parsed.data;
}

/** Serialize a profile as Beacon native JSON (`{ format, version, profile }`). */
export function exportNative(profile: FixtureProfile, space: number | string = 2): string {
  return JSON.stringify(toNative(profile), null, space);
}

/**
 * Parse Beacon native JSON (a string or an already-parsed value) and validate it through the
 * core schemas. Throws `ImportError` on malformed JSON, a wrong format/version or an invalid
 * profile.
 */
export function importNative(input: unknown): FixtureProfile {
  let value: unknown = input;
  if (typeof input === 'string') {
    try {
      value = JSON.parse(input);
    } catch {
      throw new ImportError('not valid JSON');
    }
  }
  if (typeof value === 'object' && value !== null) {
    const envelope = value as { format?: unknown; version?: unknown };
    if (envelope.format !== NATIVE_FORMAT) {
      throw new ImportError(`not a Beacon fixture file (expected format "${NATIVE_FORMAT}")`);
    }
    if (envelope.version !== NATIVE_VERSION) {
      throw new ImportError(
        `unsupported Beacon fixture version ${String(envelope.version)} (this build reads version ${NATIVE_VERSION})`,
      );
    }
  } else {
    throw new ImportError('not a Beacon fixture file');
  }
  const parsed = nativeFixtureSchema.safeParse(value);
  if (!parsed.success) {
    throw new ImportError(`invalid fixture profile: ${formatIssues(parsed.error)}`);
  }
  return parsed.data.profile;
}

export function formatIssues(error: z.ZodError, max = 5): string {
  const issues = error.issues.slice(0, max).map((i) => {
    const path = i.path.length > 0 ? `${i.path.join('.')}: ` : '';
    return `${path}${i.message}`;
  });
  const more = error.issues.length > max ? ` (+${error.issues.length - max} more)` : '';
  return issues.join('; ') + more;
}
