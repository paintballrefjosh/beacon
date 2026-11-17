import { cueRecordSchema, cuelistRecordSchema, newId, presetSchema } from '@beacon/core';
import type {
  CueId,
  CuelistId,
  FixtureValues,
  HouseLookTarget,
  PresetId,
  Venue,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { ProgramReader } from './program.js';
import { RigReader } from './rig.js';

/**
 * The default house look (SPEC §4.1).
 *
 * - A new venue (with `settings.createHouseLook`) gets a venue preset **"House Lights"**
 *   (category Intensity, scope venue) and `settings.houseLook = HOUSE_LOOK_DEFAULT`.
 * - A new show of such a venue gets a cuelist **"House"** numbered 1000 with one cue, 1 "House
 *   Lights", whose values reference the House Lights preset for every fixture the venue has
 *   *at that moment*. Fixtures added later are not in the cue (add them with `cue.update`).
 *   When the preset is still empty and the venue has fixtures, it is filled with Dimmer 80 %
 *   per profile in use, so the look does something out of the box.
 * - `venue.settings.houseLook` names the look by cuelist and cue **number**; each show resolves
 *   it in its own cuelists. If it has been pointed elsewhere, new shows get no "House" cuelist.
 *
 * These writes happen while creating a venue or show, which are not undoable, so they bypass
 * the undo recorder.
 */
export const HOUSE_LOOK_DEFAULT: HouseLookTarget = { cuelistNumber: 1000, cueNumber: '1' };
export const HOUSE_PRESET_NAME = 'House Lights';
export const HOUSE_CUELIST_NAME = 'House';
export const HOUSE_CUE_NAME = 'House Lights';
export const HOUSE_DIMMER_LEVEL = 0.8;

/** Create the (empty) "House Lights" venue preset. */
export function createHouseLightsPreset(venueDb: Db): void {
  const preset = presetSchema.parse({
    id: newId<PresetId>(),
    number: 1,
    name: HOUSE_PRESET_NAME,
    category: 'Intensity',
    scope: 'venue',
    values: { byFixture: {}, byProfile: {} },
  });
  venueDb
    .prepare('INSERT INTO presets (id, data) VALUES (?, ?)')
    .run(preset.id, JSON.stringify(preset));
}

/** Create the "House" cuelist and its cue in a new show, if the venue's settings ask for it. */
export function seedShowHouseLook(venueDb: Db, showDb: Db, venue: Venue): void {
  if (!venue.settings.createHouseLook) return;
  const target = venue.settings.houseLook ?? HOUSE_LOOK_DEFAULT;
  if (target.cuelistNumber !== HOUSE_LOOK_DEFAULT.cuelistNumber) return;

  const program = new ProgramReader(venueDb, showDb);
  if (program.cuelistByNumber(target.cuelistNumber)) return;

  const fixtures = new RigReader(venueDb).fixtures();
  let preset = program
    .presets({ scope: 'venue', category: 'Intensity' })
    .find((p) => p.name === HOUSE_PRESET_NAME);
  if (
    preset &&
    fixtures.length > 0 &&
    Object.keys(preset.values.byFixture).length === 0 &&
    Object.keys(preset.values.byProfile).length === 0
  ) {
    const byProfile = Object.fromEntries(
      [...new Set(fixtures.map((f) => f.profileId))].map((profileId) => [
        profileId,
        { Dimmer: { kind: 'raw' as const, value: HOUSE_DIMMER_LEVEL } },
      ]),
    );
    preset = presetSchema.parse({ ...preset, values: { byFixture: {}, byProfile } });
    venueDb
      .prepare('UPDATE presets SET data = ? WHERE id = ?')
      .run(JSON.stringify(preset), preset.id);
  }

  const cuelist = cuelistRecordSchema.parse({
    id: newId<CuelistId>(),
    number: target.cuelistNumber,
    name: HOUSE_CUELIST_NAME,
  });
  const values: FixtureValues = {};
  if (preset) {
    for (const fixture of fixtures) {
      values[fixture.id] = { Dimmer: { kind: 'preset', presetId: preset.id } };
    }
  }
  const cue = cueRecordSchema.parse({
    id: newId<CueId>(),
    cuelistId: cuelist.id,
    number: target.cueNumber ?? HOUSE_LOOK_DEFAULT.cueNumber,
    name: HOUSE_CUE_NAME,
    values,
  });
  showDb.transaction(() => {
    showDb
      .prepare('INSERT INTO cuelists (id, data) VALUES (?, ?)')
      .run(cuelist.id, JSON.stringify(cuelist));
    showDb
      .prepare('INSERT INTO cues (id, cuelist_id, data) VALUES (?, ?, ?)')
      .run(cue.id, cuelist.id, JSON.stringify(cue));
  })();
}
