import type { FixtureProfile } from '@beacon/core';

/** What every importer returns. `warnings` lists anything lossy or unsupported. */
export interface ImportResult {
  profile: FixtureProfile;
  /** Human-readable notes about data that was approximated, ignored or could not be mapped. */
  warnings: string[];
  /** Source categories (for example OFL `Moving Head`), used to build library indexes. */
  categories?: string[];
  /**
   * RDM personality index of each mode (parallel to `profile.modes`; `undefined` where the source
   * does not say), from OFL `rdmPersonalityIndex`. Used by RDM auto-match.
   */
  rdmPersonalities?: (number | undefined)[];
}

export interface ImportOptions {
  /**
   * When set, profile and mode ids are derived deterministically from this seed. The bundled
   * library uses it so regenerating gives identical ids. Without it ids are random UUIDv7.
   */
  idSeed?: string;
}

/** Thrown by importers when the input cannot be converted at all. */
export class ImportError extends Error {
  override readonly name = 'ImportError';
}
