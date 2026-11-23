import { profileAdd } from '@beacon/core';
import type { FixtureMode, FixtureProfile } from '@beacon/core';
import type { useRigRun } from '../api/use-rig-run.js';

type Run = ReturnType<typeof useRigRun>;

/**
 * The venue profile and mode id to create fixtures with. A profile that came from the library is
 * first added to the venue (`profile.add` is idempotent for the same profile); one already in the
 * venue is used as it is.
 */
export async function venueProfileFor(
  run: Run,
  profile: FixtureProfile,
  modeIndex: number,
  fromLibrary: boolean,
): Promise<{ profileId: FixtureProfile['id']; modeId: FixtureMode['id'] }> {
  const mode = profile.modes[modeIndex] ?? profile.modes[0];
  if (!mode) throw new Error('The profile has no modes');
  if (!fromLibrary) return { profileId: profile.id, modeId: mode.id };
  const added = await run(profileAdd, profile);
  const there =
    added.profile.modes.find((m) => m.id === mode.id) ??
    added.profile.modes.find((m) => m.name === mode.name) ??
    added.profile.modes[modeIndex];
  return { profileId: added.profile.id, modeId: there?.id ?? mode.id };
}
