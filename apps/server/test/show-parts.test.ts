import type {
  CueRecord,
  CuelistRecord,
  CuelistWithCues,
  Fixture,
  Group,
  Preset,
  PresetCategory,
  ShowParts,
  ShowPartsResult,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, createShow, createVenue, disposeAll, v1 } from './helpers.js';
import { addFixtures, harness, movingHead, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const raw = (value: number) => ({ kind: 'raw', value });

/** A show with three pars, a moving head, nested groups, presets and a cuelist that uses them. */
async function source() {
  const h = await harness();
  const pars = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  const [spot] = (await addFixtures(h, movingHead(), {
    count: 1,
    startNumber: 10,
    universe: 2,
    startAddress: 1,
  })) as [Fixture];
  const ids = pars.map((f): string => f.id) as [string, string, string];
  const front = await h.ok<Group>('group.create', { name: 'Front', fixtureIds: ids });
  const all = await h.ok<Group>('group.create', {
    name: 'All',
    members: [{ groupId: front.id }, { fixtureId: spot.id }],
  });
  const category = await h.ok<PresetCategory>('presetCategory.create', {
    name: 'Looks',
    families: ['Color'],
  });
  const { preset } = await h.ok<{ preset: Preset }>('preset.record', {
    category: category.id,
    name: 'Warm',
    values: { byFixture: { [ids[0]]: { ColorAdd_R: raw(1) }, [spot.id]: { Dimmer: raw(0.5) } } },
  });
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Service', autoPlay: true });
  const first = await h.ok<CueRecord>('cue.create', {
    cuelistId: list.id,
    name: 'Walk in',
    values: {
      [ids[0]]: { [`Preset_${category.id}`]: { kind: 'preset', presetId: preset.id } },
      [spot.id]: { Dimmer: raw(1) },
    },
    effects: [
      {
        id: '01a1ec2e-9b93-74c4-a4e2-d5f683e26927',
        name: 'Pulse',
        targets: { groupId: front.id },
        kind: 'waveform',
        waveform: 'sine',
        attributes: 'Intensity',
        rate: { mode: 'hz', hz: 1 },
        size: 0.5,
      },
    ],
  });
  await h.ok('cue.create', { cuelistId: list.id, name: 'Back to 1', link: { cueId: first.id } });
  const file = (
    await h.server.app.inject({
      url: v1(`/shows/${h.show.id}/export`),
      headers: { cookie: h.admin.cookie },
    })
  ).rawPayload;
  return { h, ids, spot, front, all, category, preset, list, file };
}

const upload = async (h: Harness, file: Buffer, cookie = h.admin.cookie) => {
  const res = await api<ShowParts>(h.server, 'POST', v1('/shows/parts'), {
    cookie,
    body: file,
    headers: { 'content-type': 'application/x-beaconshow' },
  });
  return { status: res.status, body: res.body };
};

describe('importing parts of a show file', () => {
  it('brings a cuelist into another venue with everything it uses, and undoes in one step', async () => {
    const from = await source();
    const h = await harness();
    // The same make and model, another profile and other ids; light 3 and the spot are not here.
    const here = await addFixtures(h, rgbwPar(), { count: 2, universe: 5, startAddress: 1 }, 1);
    const existing = await h.ok<CuelistRecord>('cuelist.create', { name: 'Mine' });
    expect(existing.number).toBe(from.list.number);

    const parts = await upload(h, from.file);
    expect(parts.status).toBe(201);
    expect(parts.body).toMatchObject({
      show: from.h.show.name,
      sameVenue: false,
      fixtures: { total: 4, missing: ['3 "Par 3"', '10 "Spot 10"'] },
    });
    expect(parts.body.groups.map((g) => [g.name, g.here])).toEqual([
      ['Front', false],
      ['All', false],
    ]);
    expect(parts.body.presets.find((p) => p.name === 'Warm')?.category).toBe('Looks');
    expect(parts.body.cuelists.find((l) => l.name === 'Service')?.cueCount).toBe(2);

    const before = (await h.get<CuelistRecord[]>('/cuelists')).body.length;
    const result = await h.ok<ShowPartsResult>('show.importParts', {
      source: parts.body.source,
      cuelistIds: [from.list.id],
    });
    expect(result).toMatchObject({ cues: 2, alongside: 2 });
    expect(result.skippedFixtures.sort()).toEqual(['10 "Spot 10"', '3 "Par 3"']);

    const list = (await h.get<CuelistWithCues>(`/cuelists/${result.cuelists[0]}`)).body;
    expect(list).toMatchObject({ name: 'Service', autoPlay: false });
    expect(list.number).not.toBe(existing.number);
    const [one, two] = list.cues as [CueRecord, CueRecord];
    const presets = (await h.get<Preset[]>('/presets')).body;
    const preset = presets.find((p) => p.id === result.presets[0]);
    expect(preset).toMatchObject({ name: 'Warm', scope: 'show' });
    expect(preset?.values.byFixture).toEqual({ [here[0]?.id ?? '']: { ColorAdd_R: raw(1) } });
    expect(one.values).toEqual({
      [here[0]?.id ?? '']: {
        [`Preset_${preset?.category}`]: { kind: 'preset', presetId: preset?.id },
      },
    });
    expect(one.effects[0]?.targets.groupId).toBe(result.groups[0]);
    expect(two.link?.cueId).toBe(one.id);
    const group = (await h.get<Group[]>('/groups')).body.find((g) => g.id === result.groups[0]);
    expect(group?.members).toEqual(here.map((f) => ({ fixtureId: f.id })));

    // Again: what the cuelist uses is here now, so only the cuelist is added.
    const again = await h.ok<ShowPartsResult>('show.importParts', {
      source: parts.body.source,
      cuelistIds: [from.list.id],
    });
    expect(again).toMatchObject({ groups: [], presets: [], alongside: 0, cues: 2 });
    expect(again.cuelists[0]).not.toBe(result.cuelists[0]);

    await h.ok('undo');
    await h.ok('undo');
    expect((await h.get<CuelistRecord[]>('/cuelists')).body).toHaveLength(before);
    expect((await h.get<Group[]>('/groups')).body).toEqual([]);
    expect((await h.get<Preset[]>('/presets')).body.some((p) => p.name === 'Warm')).toBe(false);
  });

  it('copies picked items that are already here, with a free number', async () => {
    const from = await source();
    const parts = await upload(from.h, from.file);
    expect(parts.body.sameVenue).toBe(true);
    expect(parts.body.groups.every((g) => g.here)).toBe(true);
    const result = await from.h.ok<ShowPartsResult>('show.importParts', {
      source: parts.body.source,
      groupIds: [from.all.id],
      presetIds: [from.preset.id],
    });
    expect(result).toMatchObject({ alongside: 0, skippedFixtures: [] });
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).not.toBe(from.all.id);
    const copy = (await from.h.get<Group[]>('/groups')).body.find((g) => g.id === result.groups[0]);
    expect(copy).toMatchObject({ number: 3, members: from.all.members });
  });

  it('refuses bad files, unknown ids, empty picks and people who may not program', async () => {
    const from = await source();
    const h = await harness();
    expect((await upload(h, Buffer.from('nope'))).status).toBe(400);
    expect((await upload(h, from.file, h.operator.cookie)).status).toBe(403);
    const { source: src } = (await upload(h, from.file)).body;
    expect((await h.run('show.importParts', { source: src })).status).toBe(400);
    expect((await h.run('show.importParts', { source: src, groupIds: [h.show.id] })).status).toBe(
      404,
    );
    expect((await h.get<Group[]>('/groups')).body).toEqual([]);
    h.clock.now += 31 * 60 * 1000;
    const late = await h.run('show.importParts', { source: src, groupIds: [from.front.id] });
    expect(late.status).not.toBe(200);
  });

  it('puts presets of an unknown category under All for people who cannot add categories', async () => {
    const from = await source();
    const h = await harness();
    const { source: src } = (await upload(h, from.file, h.programmer.cookie)).body;
    const result = await h.ok<ShowPartsResult>(
      'show.importParts',
      { source: src, presetIds: [from.preset.id] },
      h.programmer,
    );
    const presets = (await h.get<Preset[]>('/presets')).body;
    expect(presets.find((p) => p.id === result.presets[0])?.category).toBe('All');
  });
});

describe('importing parts of a show on this computer', () => {
  it('reads the other show and uses its lights as they are in the shared venue', async () => {
    const { h, list, front } = await source();
    const other = await createShow(h.server, h.admin.cookie, h.venue.id, 'Easter');
    await h.ok('show.open', { showId: other.id });
    const parts = (await h.get<ShowParts>(`/shows/${h.show.id}/parts`)).body;
    expect(parts).toMatchObject({ sameVenue: true, fixtures: { total: 4, missing: [] } });
    const result = await h.ok<ShowPartsResult>('show.importParts', {
      source: parts.source,
      cuelistIds: [list.id],
    });
    // The group is in the venue both shows use; the show's own preset is not.
    expect(result).toMatchObject({ groups: [], alongside: 1, cues: 2, skippedFixtures: [] });
    const copy = (await h.get<CuelistWithCues>(`/cuelists/${result.cuelists[0]}`)).body;
    expect(copy.cues[0]?.effects[0]?.targets.groupId).toBe(front.id);
    expect(copy.cues[0]?.values).toHaveProperty(Object.keys(copy.cues[0]?.values ?? {})[1] ?? '');

    const self = await h.run('show.importParts', {
      source: { showId: other.id },
      cuelistIds: [list.id],
    });
    expect(self.status).toBe(400);
  });

  it('works between two venues of this computer', async () => {
    const { h, front } = await source();
    const venue = await createVenue(h.server, h.admin.cookie, 'Chapel');
    const show = await createShow(h.server, h.admin.cookie, venue.id, 'Chapel show');
    await h.ok('show.open', { showId: show.id });
    const result = await h.ok<ShowPartsResult>('show.importParts', {
      source: { showId: h.show.id },
      groupIds: [front.id],
    });
    expect(result.skippedFixtures).toHaveLength(3);
    expect((await h.get<Group[]>('/groups')).body).toMatchObject([{ name: 'Front', members: [] }]);
  });
});
