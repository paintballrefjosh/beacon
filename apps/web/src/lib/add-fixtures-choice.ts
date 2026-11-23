/** A fixture type picked for "Add fixtures": a library entry, or a profile already in the venue. */
export type FixtureChoice = { kind: 'library'; key: string } | { kind: 'venue'; profileId: string };

export const sameChoice = (a: FixtureChoice | null, b: FixtureChoice | null): boolean =>
  a !== null &&
  b !== null &&
  a.kind === b.kind &&
  (a.kind === 'library'
    ? a.key === (b as typeof a).key
    : a.profileId === (b as typeof a).profileId);
