/** Where a compiler diagnostic came from (all fields optional). */
export interface DiagnosticRef {
  cuelistId?: string;
  cueId?: string;
  fixtureId?: string;
  presetId?: string;
}

/**
 * A non-fatal problem found while compiling or resolving a show: a dangling preset reference,
 * an unsupported trigger, a fixture whose profile is missing... The compiler never throws on
 * bad data; it skips the offending item and reports it here.
 */
export interface Diagnostic {
  level: 'warning' | 'error';
  message: string;
  ref?: DiagnosticRef;
}
