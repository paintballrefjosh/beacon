import {
  BeaconError,
  cueCreate,
  cueNumberSchema,
  cueRecordSchema,
  cuelistCreate,
  cuelistRecordSchema,
  fixtureSchema,
  groupSchema,
  newId,
  normalizeCueNumber,
  presetSchema,
} from '@beacon/core';
import type {
  CueId,
  CueRecord,
  CuelistId,
  CuelistRecord,
  Fixture,
  FixtureId,
  FixtureMode,
  FixtureProfile,
  GroupId,
  PresetId,
  Show,
  Venue,
  VistaReport,
  vistaImportSchema,
} from '@beacon/core';
import type { z } from 'zod';
import type { Catalog } from '../catalog/catalog.js';
import { readPlan } from '../catalog/plan.js';
import { ProfileResources } from '../catalog/scene.js';
import { applyPlanChanges } from '../commands/handlers-plan.js';
import { checkPatch } from '../commands/rig-support.js';
import { toJsonDoc } from '../undo/doc-json.js';
import { EntityWriter } from '../undo/doc-tables.js';
import { ChangeRecorder } from '../undo/recorder.js';
import type { ProfileResourceFile } from '../uploads.js';
import { layOut } from './layout.js';
import type { ParsedVistaShow } from './parse.js';
import { readPatch } from './patch-csv.js';
import { buildProgram } from './program.js';

export type VistaChoices = z.output<typeof vistaImportSchema>;

/**
 * What the choices would create. Nothing is written: `writeVistaShow` turns this into a venue
 * and a show once `report.problems` is empty.
 */
export function planVistaImport(
  parsed: ParsedVistaShow,
  input: VistaChoices,
  takenVenueNames: readonly string[],
) {
  const patch = readPatch(input.patch);
  const problems: string[] = [];
  const inShow = new Set(parsed.fixtureNumbers);
  const numbers = new Set(patch.map((row) => row.number));

  if (takenVenueNames.some((name) => name.toLowerCase() === input.venueName.toLowerCase())) {
    problems.push(`A venue called "${input.venueName}" already exists. Choose another name.`);
  }
  const missing = patch.filter((row) => !inShow.has(row.number)).map((row) => row.number);
  if (missing.length > 0) {
    problems.push(
      `The patch export lists fixtures that are not in the show file: ${missing.slice(0, 20).join(', ')}. Are the two files from the same show?`,
    );
  }

  const typeCounts = new Map<string, number>();
  for (const row of patch) typeCounts.set(row.type, (typeCounts.get(row.type) ?? 0) + 1);

  const chosen = new Map<string, { profile: FixtureProfile; mode: FixtureMode }>();
  for (const type of typeCounts.keys()) {
    const choice = input.types.find((entry) => entry.type === type);
    const mode = choice?.profile.modes.find((m) => m.id === choice.modeId);
    if (choice && mode) chosen.set(type, { profile: choice.profile, mode });
    else problems.push(`Choose a fixture profile and mode for "${type}".`);
  }

  // One profile per source in the venue, as `profile.add` keeps it.
  const profiles = new Map<string, FixtureProfile>();
  const added = new Map<string, FixtureProfile>();
  for (const entry of chosen.values()) {
    const { profile } = entry;
    const key = profile.sourceRef
      ? JSON.stringify([profile.source, profile.sourceRef, profile.revision])
      : profile.id;
    const same = added.get(key);
    if (same) {
      entry.profile = same;
      entry.mode = same.modes.find((m) => m.name === entry.mode.name) ?? entry.mode;
    } else {
      added.set(key, profile);
      profiles.set(profile.id, profile);
    }
  }

  const layout = layOut(parsed.positions, numbers, input.layout);

  const ids = new Map<number, FixtureId>();
  const fixtures: Fixture[] = [];
  for (const row of patch) {
    const choice = chosen.get(row.type);
    if (!choice) continue;
    const position = layout.positions.get(row.number);
    try {
      const fixture = fixtureSchema.parse({
        id: newId<FixtureId>(),
        number: row.number,
        name: row.name || `${choice.profile.shortName} ${row.number}`,
        profileId: choice.profile.id,
        modeId: choice.mode.id,
        patch: { universe: row.universe, address: row.address },
        ...(position ? { position } : {}),
      });
      ids.set(row.number, fixture.id);
      fixtures.push(fixture);
    } catch {
      problems.push(
        `Fixture ${row.number} has a number or address (${row.universe}:${row.address}) that Beacon cannot use.`,
      );
    }
  }
  try {
    checkPatch({
      final: fixtures,
      profiles,
      changed: new Set(fixtures.map((f) => f.id)),
      allowOverlap: false,
      outputUniverses: new Set(fixtures.map((f) => f.patch?.universe ?? 0)),
    });
  } catch (error) {
    if (!BeaconError.is(error)) throw error;
    problems.push(error.message.replace(/ Pass allowOverlap.*$/, ''));
  }

  const wanted = parsed.cuelists.filter(
    (list) => !input.cuelists || input.cuelists.includes(list.name),
  );
  for (const list of wanted) {
    const given = input.cueNumbers[list.name];
    if (!given) continue;
    const valid = given.every((n) => cueNumberSchema.safeParse(n).success);
    if (given.length !== list.cues.length) {
      problems.push(
        `"${list.name}" has ${list.cues.length} cues but ${given.length} cue numbers were given.`,
      );
    } else if (!valid || new Set(given.map(normalizeCueNumber)).size !== given.length) {
      problems.push(`The cue numbers for "${list.name}" are not valid, or one is repeated.`);
    }
  }

  const modes = new Map<number, FixtureMode>();
  for (const row of patch) {
    const choice = chosen.get(row.type);
    if (choice) modes.set(row.number, choice.mode);
  }
  const program = buildProgram({
    cuelists: wanted,
    presetNames: parsed.presetNames,
    modes,
    cueNumbers: input.cueNumbers,
    effectSwing: input.effectSwing,
  });

  const groups = parsed.groups
    .map((group) => ({
      name: group.name,
      members: group.members.filter((number) => numbers.has(number)),
    }))
    .filter((group) => group.members.length > 0);

  const report: VistaReport = {
    problems,
    types: [...typeCounts].map(([type, count]) => ({ type, fixtures: count })),
    fixtures: patch.length,
    leftOutFixtures: parsed.fixtureNumbers.filter((n) => !numbers.has(n)).sort((a, b) => a - b),
    unplaced: layout.unplaced,
    groups: groups.length,
    cues: program.cuelists.reduce((sum, list) => sum + list.cues.length, 0),
    presets: program.presets.length,
    skippedEffects: [...program.skippedEffects].map(([effect, times]) => ({ effect, times })),
    skippedValues: [...program.skippedValues.values()].reduce((sum, n) => sum + n, 0),
  };
  return { report, profiles: [...profiles.values()], fixtures, ids, groups, program, layout };
}

export type VistaPlan = ReturnType<typeof planVistaImport>;

/** The documents of the programming, built and validated before anything is created. */
function programDocuments(plan: VistaPlan) {
  const id = (number: number): FixtureId => {
    const found = plan.ids.get(number);
    if (!found) throw new Error(`fixture ${number} was not patched`);
    return found;
  };

  const groups = plan.groups.map((group, index) =>
    groupSchema.parse({
      id: newId<GroupId>(),
      number: index + 1,
      name: group.name,
      members: group.members.map((number) => ({ fixtureId: id(number) })),
    }),
  );

  const presetIds = new Map<string, PresetId>();
  const inCategory = new Map<string, number>();
  const presets = plan.program.presets.map((preset) => {
    const byFixture: Record<string, Record<string, { kind: 'raw'; value: number }>> = {};
    for (const [key, value] of preset.values) {
      const [number, attribute = ''] = key.split(' ');
      (byFixture[id(Number(number))] ??= {})[attribute] = { kind: 'raw', value };
    }
    const number = (inCategory.get(preset.category) ?? 0) + 1;
    inCategory.set(preset.category, number);
    const presetId = newId<PresetId>();
    presetIds.set(preset.id, presetId);
    return presetSchema.parse({
      id: presetId,
      number,
      name: preset.name,
      category: preset.category,
      scope: 'show',
      values: { byFixture, byProfile: {} },
    });
  });

  const cuelists: CuelistRecord[] = [];
  const cues: CueRecord[] = [];
  for (const [index, list] of plan.program.cuelists.entries()) {
    const { number: _unset, ...settings } = cuelistCreate.input.parse({ name: list.name });
    const cuelist = cuelistRecordSchema.parse({
      ...settings,
      id: newId<CuelistId>(),
      number: index + 1,
    });
    cuelists.push(cuelist);
    for (const cue of list.cues) {
      const values: Record<string, Record<string, unknown>> = {};
      for (const { fixture, attribute, value, preset } of cue.values) {
        (values[id(fixture)] ??= {})[attribute] = preset
          ? { kind: 'preset', presetId: presetIds.get(preset) }
          : { kind: 'raw', value };
      }
      const input = cueCreate.input.parse({
        cuelistId: cuelist.id,
        number: cue.number,
        name: cue.name,
        mode: 'blocked',
        values,
        effects: cue.effects.map((effect) => ({
          ...effect,
          targets: { fixtureIds: effect.targets.fixtureIds.map(id) },
        })),
        timing: { fadeSec: cue.fadeSec },
        trigger:
          cue.followSec === null ? { kind: 'go' } : { kind: 'follow', waitSec: cue.followSec },
      });
      cues.push(
        cueRecordSchema.parse({
          ...input,
          id: newId<CueId>(),
          number: normalizeCueNumber(cue.number),
          timing: input.timing ?? {},
        }),
      );
    }
  }
  return { groups, presets, cuelists, cues };
}

/**
 * Add the planned venue and show. The show is **not opened**, so nothing on stage changes. A
 * failure leaves nothing behind.
 */
export function writeVistaShow(
  catalog: Catalog,
  plan: VistaPlan,
  names: { venueName: string; showName: string },
  pictures: (profileId: string) => ProfileResourceFile[] | undefined,
): { show: Show; venue: Venue } {
  if (plan.report.problems.length > 0) {
    throw BeaconError.conflict(plan.report.problems.join(' '));
  }
  const docs = programDocuments(plan);
  const venue = catalog.venues.create({ name: names.venueName, createHouseLook: false });
  let show: Show | undefined;
  try {
    show = catalog.shows.create({ name: names.showName, venueId: venue.id });
    const venueDb = catalog.venues.handle(venue.id);
    const showDb = catalog.shows.handle(show.id);
    // A recorder nobody reads: a new venue and show have nothing to undo.
    const recorder = new ChangeRecorder();
    const inVenue = new EntityWriter(recorder, 'venue', venue.id, venueDb);
    const inShow = new EntityWriter(recorder, 'show', show.id, showDb);
    const planBefore = inVenue.get('plan', venue.id) ?? null;
    const floor = applyPlanChanges(
      readPlan(venueDb, venue.id),
      { widthM: plan.layout.widthM, depthM: plan.layout.depthM },
      () => false,
    );

    venueDb.transaction(() => {
      for (const profile of plan.profiles) {
        inVenue.put('profiles', profile, null);
        const resources = new ProfileResources(venueDb);
        for (const file of pictures(profile.id) ?? []) {
          resources.put(profile.id, {
            name: file.name,
            mime: file.mime,
            bytes: Buffer.from(file.bytes),
          });
        }
      }
      inVenue.putMany(
        'fixtures',
        plan.fixtures.map((after) => ({ after, before: null })),
      );
      inVenue.put('plan', toJsonDoc({ id: venue.id, ...floor }) as { id: string }, planBefore);
      for (const group of docs.groups) inVenue.put('groups', group, null);
    })();
    showDb.transaction(() => {
      for (const preset of docs.presets) inShow.put('presets', preset, null);
      for (const cuelist of docs.cuelists) inShow.put('cuelists', cuelist, null);
      for (const cue of docs.cues) inShow.put('cues', cue, null);
    })();
    return { show: catalog.shows.require(show.id), venue: catalog.venues.require(venue.id) };
  } catch (error) {
    if (show) catalog.shows.delete(show.id);
    catalog.venues.delete(venue.id);
    throw error;
  }
}
