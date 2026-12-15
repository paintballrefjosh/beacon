import type {
  CueRecord,
  CuelistRecord,
  CuelistWithCues,
  Fixture,
  Group,
  Preset,
  ShowChangeEvent,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, createToken, disposeAll, v1 } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const raw = (value: number) => ({ kind: 'raw' as const, value });
const preset = (presetId: string) => ({ kind: 'preset' as const, presetId });

/** A harness with an open show and a venue with three RGBW pars. */
async function rig() {
  const h = await harness();
  const fixtures = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  return { h, fixtures, ids: fixtures.map((f): string => f.id) };
}

async function addCuelist(h: Harness, name = 'Main', extra: Record<string, unknown> = {}) {
  return h.ok<CuelistRecord>('cuelist.create', { name, ...extra });
}

async function addCue(h: Harness, cuelistId: string, extra: Record<string, unknown> = {}) {
  return h.ok<CueRecord>('cue.create', { cuelistId, ...extra });
}

const cuesOf = async (h: Harness, cuelistId: string) =>
  (await h.get<CueRecord[]>(`/cuelists/${cuelistId}/cues`)).body;

/** Everything the programming commands touch, for undo/redo comparisons. */
async function state(h: Harness) {
  return {
    groups: (await h.get<Group[]>('/groups')).body,
    presets: (await h.get<Preset[]>('/presets')).body,
    cuelists: (await h.get<(CuelistRecord & { cues: CueRecord[] })[]>('/cuelists?include=cues'))
      .body,
    fixtures: await h.fixtures(),
  };
}

/** Run a mutation, check that undo restores the earlier state and redo the later one. */
async function roundTrip(h: Harness, mutate: () => Promise<unknown>) {
  const before = await state(h);
  await mutate();
  const after = await state(h);
  expect(after).not.toEqual(before);
  const undone = await h.ok<{ applied: number; warnings: string[] }>('undo');
  expect(undone.applied).toBe(1);
  expect(undone.warnings).toEqual([]);
  expect(await state(h)).toEqual(before);
  const redone = await h.ok<{ applied: number; warnings: string[] }>('redo');
  expect(redone.applied).toBe(1);
  expect(redone.warnings).toEqual([]);
  expect(await state(h)).toEqual(after);
}

const fixtureMembers = (...ids: (string | undefined)[]) =>
  ids.map((fixtureId) => ({ fixtureId: fixtureId as string }));

describe('groups', () => {
  it('creates groups with automatic numbers, ordered fixtures and a color', async () => {
    const { h, ids } = await rig();
    const a = await h.ok<Group>('group.create', {
      name: 'Front',
      fixtureIds: [ids[2], ids[0]],
      color: '#ff8800',
    });
    expect(a).toMatchObject({ number: 1, name: 'Front', color: '#ff8800' });
    expect(a.members).toEqual(fixtureMembers(ids[2], ids[0]));
    const b = await h.ok<Group>('group.create', {});
    expect(b).toMatchObject({ number: 2, name: 'Group 2', members: [] });
    const c = await h.ok<Group>('group.create', { number: 10, name: 'Back' });
    expect(c.number).toBe(10);
    expect((await h.get<Group[]>('/groups')).body.map((g) => g.number)).toEqual([1, 2, 10]);
  });

  it('keeps numbers unique per venue and checks the fixtures exist', async () => {
    const { h, ids } = await rig();
    await h.ok('group.create', { number: 3 });
    const dupe = await h.run('group.create', { number: 3 });
    expect(dupe.status).toBe(409);
    const unknown = await h.run('group.create', { fixtureIds: [ids[0], crypto.randomUUID()] });
    expect(unknown.status).toBe(404);
    expect((await h.run('group.create', { fixtureIds: [ids[0], ids[0]] })).status).toBe(400);
    expect((await h.get<Group[]>('/groups')).body).toHaveLength(1);
  });

  it('updates name, number, color and fixtures; renumbering onto a used number fails', async () => {
    const { h, ids } = await rig();
    const a = await h.ok<Group>('group.create', { name: 'A', color: '#000000' });
    const b = await h.ok<Group>('group.create', { name: 'B' });
    const updated = await h.ok<Group>('group.update', {
      groupId: a.id,
      name: 'Alpha',
      number: 5,
      color: null,
      fixtureIds: [ids[1], ids[0]],
    });
    expect(updated).toMatchObject({
      name: 'Alpha',
      number: 5,
      members: fixtureMembers(ids[1], ids[0]),
    });
    expect(updated.color).toBeUndefined();
    expect((await h.run('group.update', { groupId: b.id, number: 5 })).status).toBe(409);
    expect((await h.run('group.update', { groupId: crypto.randomUUID() })).status).toBe(404);
  });

  it('records a selection: new, by number, by id, keeping name and color', async () => {
    const { h, ids } = await rig();
    const first = await h.ok<{ group: Group; created: boolean }>('group.record', {
      fixtureIds: [ids[0], ids[1]],
      name: 'Wash',
      color: '#00ff00',
    });
    expect(first.created).toBe(true);
    expect(first.group).toMatchObject({ number: 1, name: 'Wash' });

    const byNumber = await h.ok<{ group: Group; created: boolean }>('group.record', {
      number: 1,
      fixtureIds: [ids[2]],
    });
    expect(byNumber.created).toBe(false);
    expect(byNumber.group).toMatchObject({ id: first.group.id, name: 'Wash', color: '#00ff00' });
    expect(byNumber.group.members).toEqual(fixtureMembers(ids[2]));

    const byId = await h.ok<{ group: Group; created: boolean }>('group.record', {
      groupId: first.group.id,
      fixtureIds: [ids[1], ids[0]],
      name: 'Renamed',
    });
    expect(byId.group).toMatchObject({
      name: 'Renamed',
      members: fixtureMembers(ids[1], ids[0]),
    });

    const fresh = await h.ok<{ group: Group; created: boolean }>('group.record', {
      number: 7,
      fixtureIds: [ids[0]],
    });
    expect(fresh).toMatchObject({ created: true, group: { number: 7, name: 'Group 7' } });
    expect(
      (await h.run('group.record', { groupId: crypto.randomUUID(), fixtureIds: [ids[0]] })).status,
    ).toBe(404);
  });

  it('deletes a group', async () => {
    const { h } = await rig();
    const g = await h.ok<Group>('group.create', {});
    await h.ok('group.delete', { groupId: g.id });
    expect((await h.get<Group[]>('/groups')).body).toEqual([]);
    expect((await h.run('group.delete', { groupId: g.id })).status).toBe(404);
  });

  it('undoes and redoes every group command', async () => {
    const { h, ids } = await rig();
    await roundTrip(h, () => h.ok('group.create', { name: 'A', fixtureIds: ids }));
    const [g] = (await h.get<Group[]>('/groups')).body;
    await roundTrip(h, () => h.ok('group.update', { groupId: g?.id, name: 'B', number: 4 }));
    await roundTrip(h, () => h.ok('group.record', { number: 4, fixtureIds: [ids[0]] }));
    await roundTrip(h, () => h.ok('group.record', { fixtureIds: [ids[0]] }));
    await roundTrip(h, () => h.ok('group.delete', { groupId: g?.id }));
  });
});

describe('presets', () => {
  it('records presets with automatic numbers per category and scope', async () => {
    const { h, ids } = await rig();
    const values = { byFixture: { [ids[0] as string]: { ColorAdd_R: raw(1) } } };
    const a = await h.ok<{ preset: Preset; created: boolean }>('preset.record', {
      category: 'Color',
      name: 'Red',
      values,
    });
    expect(a.created).toBe(true);
    expect(a.preset).toMatchObject({ number: 1, name: 'Red', category: 'Color', scope: 'show' });
    const b = await h.ok<{ preset: Preset }>('preset.record', { category: 'Color' });
    expect(b.preset).toMatchObject({ number: 2, name: 'Color 2' });
    const c = await h.ok<{ preset: Preset }>('preset.record', { category: 'Beam' });
    expect(c.preset.number).toBe(1);
    // Position presets default to the venue, everything else to the show.
    const pos = await h.ok<{ preset: Preset }>('preset.record', { category: 'Position' });
    expect(pos.preset.scope).toBe('venue');
    const explicit = await h.ok<{ preset: Preset }>('preset.record', {
      category: 'Color',
      scope: 'venue',
    });
    expect(explicit.preset).toMatchObject({ scope: 'venue', number: 1 });
  });

  it('keeps venue and show presets apart and filters the list', async () => {
    const { h } = await rig();
    await h.ok('preset.record', { category: 'Color', scope: 'show', name: 'S' });
    await h.ok('preset.record', { category: 'Color', scope: 'venue', name: 'V' });
    const all = (await h.get<Preset[]>('/presets')).body;
    // The venue already has the default "House Lights".
    expect(all.map((p) => p.name).sort()).toEqual(['House Lights', 'S', 'V']);
    const venue = (await h.get<Preset[]>('/presets?scope=venue')).body;
    expect(venue.map((p) => p.name).sort()).toEqual(['House Lights', 'V']);
    expect(
      (await h.get<Preset[]>('/presets?scope=show&category=Color')).body.map((p) => p.name),
    ).toEqual(['S']);
    expect((await h.get<Preset[]>('/presets?category=Beam')).body).toEqual([]);
    expect((await h.get('/presets?category=Not%20valid')).status).toBe(400);
  });

  it('overwrites by number within category and scope, replacing or merging values', async () => {
    const { h, ids } = await rig();
    const [f0, f1] = ids as [string, string];
    const first = await h.ok<{ preset: Preset }>('preset.record', {
      category: 'Color',
      number: 4,
      name: 'Warm',
      values: { byFixture: { [f0]: { ColorAdd_R: raw(1), ColorAdd_G: raw(0.5) } } },
    });
    const replaced = await h.ok<{ preset: Preset; created: boolean }>('preset.record', {
      category: 'Color',
      number: 4,
      values: { byFixture: { [f1]: { ColorAdd_B: raw(1) } } },
    });
    expect(replaced.created).toBe(false);
    expect(replaced.preset.id).toBe(first.preset.id);
    expect(replaced.preset.name).toBe('Warm');
    expect(replaced.preset.values.byFixture).toEqual({ [f1]: { ColorAdd_B: raw(1) } });

    const merged = await h.ok<{ preset: Preset }>('preset.record', {
      category: 'Color',
      number: 4,
      merge: true,
      values: { byFixture: { [f1]: { ColorAdd_G: raw(0.2) }, [f0]: { ColorAdd_R: raw(0.1) } } },
    });
    expect(merged.preset.values.byFixture).toEqual({
      [f0]: { ColorAdd_R: raw(0.1) },
      [f1]: { ColorAdd_B: raw(1), ColorAdd_G: raw(0.2) },
    });
    // Same number in another category or scope is a different preset.
    const other = await h.ok<{ preset: Preset; created: boolean }>('preset.record', {
      category: 'Beam',
      number: 4,
    });
    expect(other.created).toBe(true);
    const venue = await h.ok<{ preset: Preset; created: boolean }>('preset.record', {
      category: 'Color',
      number: 4,
      scope: 'venue',
    });
    expect(venue.created).toBe(true);
  });

  it('records by-profile fallbacks and validates fixtures, profiles and nesting', async () => {
    const { h, ids, fixtures } = await rig();
    const profileId = (fixtures[0] as Fixture).profileId;
    const ok = await h.ok<{ preset: Preset }>('preset.record', {
      category: 'Intensity',
      values: { byProfile: { [profileId]: { Dimmer: raw(0.5) } } },
    });
    expect(ok.preset.values.byProfile).toEqual({ [profileId]: { Dimmer: raw(0.5) } });
    const unknownFixture = await h.run('preset.record', {
      category: 'Color',
      values: { byFixture: { [crypto.randomUUID()]: { ColorAdd_R: raw(1) } } },
    });
    expect(unknownFixture.status).toBe(404);
    const unknownProfile = await h.run('preset.record', {
      category: 'Color',
      values: { byProfile: { [crypto.randomUUID()]: { ColorAdd_R: raw(1) } } },
    });
    expect(unknownProfile.status).toBe(404);
    const nested = await h.run('preset.record', {
      category: 'Color',
      values: { byFixture: { [ids[0] as string]: { ColorAdd_R: preset(ok.preset.id) } } },
    });
    expect(nested.status).toBe(400);
  });

  it('updates name, number and patches values; number conflicts are rejected', async () => {
    const { h, ids } = await rig();
    const [f0, f1] = ids as [string, string];
    const a = await h.ok<{ preset: Preset }>('preset.record', {
      category: 'Color',
      values: { byFixture: { [f0]: { ColorAdd_R: raw(1), ColorAdd_G: raw(1) } } },
    });
    const b = await h.ok<{ preset: Preset }>('preset.record', { category: 'Color', number: 9 });
    const updated = await h.ok<Preset>('preset.update', {
      presetId: a.preset.id,
      name: 'Renamed',
      number: 3,
      values: {
        byFixture: {
          remove: [{ fixtureId: f0, attribute: 'ColorAdd_G' }],
          set: { [f1]: { ColorAdd_B: raw(0.5) } },
        },
      },
    });
    expect(updated).toMatchObject({ name: 'Renamed', number: 3 });
    expect(updated.values.byFixture).toEqual({
      [f0]: { ColorAdd_R: raw(1) },
      [f1]: { ColorAdd_B: raw(0.5) },
    });
    expect((await h.run('preset.update', { presetId: a.preset.id, number: 9 })).status).toBe(409);
    expect((await h.run('preset.update', { presetId: crypto.randomUUID() })).status).toBe(404);
    expect(b.preset.number).toBe(9);
  });

  it('deletes a preset and reports how many cues referenced it, leaving them dangling', async () => {
    const { h, ids } = await rig();
    const p = (
      await h.ok<{ preset: Preset }>('preset.record', {
        category: 'Intensity',
        values: { byFixture: { [ids[0] as string]: { Dimmer: raw(1) } } },
      })
    ).preset;
    const list1 = await addCuelist(h, 'One');
    const list2 = await addCuelist(h, 'Two');
    const ref = {
      [ids[0] as string]: { Dimmer: preset(p.id) },
      [ids[1] as string]: { Dimmer: preset(p.id) },
    };
    await addCue(h, list1.id, { values: ref });
    await addCue(h, list1.id, { values: ref });
    await addCue(h, list2.id, { values: { [ids[2] as string]: { Dimmer: preset(p.id) } } });
    await addCue(h, list2.id, { values: { [ids[2] as string]: { Dimmer: raw(1) } } });

    const out = await h.ok<{ references: { cues: number; cuelists: number; entries: number } }>(
      'preset.delete',
      { presetId: p.id },
    );
    expect(out.references).toEqual({ cues: 3, cuelists: 2, entries: 5 });
    expect((await h.get(`/presets/${p.id}`)).status).toBe(404);
    // Dangling references are left alone.
    const cues = await cuesOf(h, list1.id);
    expect(cues[0]?.values[ids[0] as never]).toEqual({ Dimmer: preset(p.id) });
  });

  it('unlinks references into the values the preset gave, so the look stays', async () => {
    const { h, ids, fixtures } = await rig();
    const [f0, f1, f2] = ids as [string, string, string];
    const profileId = (fixtures[0] as Fixture).profileId;
    const p = (
      await h.ok<{ preset: Preset }>('preset.record', {
        category: 'Intensity',
        values: {
          byFixture: { [f0]: { Dimmer: raw(0.9) } },
          byProfile: { [profileId]: { Dimmer: raw(0.4) } },
        },
      })
    ).preset;
    const list = await addCuelist(h);
    const cue = await addCue(h, list.id, {
      values: {
        [f0]: { Dimmer: preset(p.id) },
        [f1]: { Dimmer: preset(p.id), ColorAdd_R: raw(1) },
        [f2]: { ColorAdd_G: preset(p.id) },
      },
    });
    await roundTrip(h, () => h.ok('preset.delete', { presetId: p.id, mode: 'unlink' }));
    const after = (await cuesOf(h, list.id))[0] as CueRecord;
    expect(after.id).toBe(cue.id);
    expect(after.values[f0 as never]).toEqual({ Dimmer: raw(0.9) }); // byFixture wins
    expect(after.values[f1 as never]).toEqual({ Dimmer: raw(0.4), ColorAdd_R: raw(1) }); // byProfile
    // A reference gives everything the preset holds, whatever key it is stored under.
    expect(after.values[f2 as never]).toEqual({ Dimmer: raw(0.4) });
  });

  it('undoes and redoes preset commands in both scopes', async () => {
    const { h, ids } = await rig();
    const values = { byFixture: { [ids[0] as string]: { ColorAdd_R: raw(1) } } };
    await roundTrip(h, () => h.ok('preset.record', { category: 'Color', values }));
    await roundTrip(h, () => h.ok('preset.record', { category: 'Color', scope: 'venue', values }));
    const [p] = (await h.get<Preset[]>('/presets?scope=show')).body;
    await roundTrip(h, () => h.ok('preset.update', { presetId: p?.id, name: 'X' }));
    await roundTrip(h, () =>
      h.ok('preset.record', {
        category: 'Color',
        number: p?.number,
        values: { byFixture: { [ids[1] as string]: { ColorAdd_G: raw(0.3) } } },
        merge: true,
      }),
    );
    await roundTrip(h, () => h.ok('preset.delete', { presetId: p?.id }));
  });
});

describe('cuelists', () => {
  it('creates cuelists with defaults and automatic numbers', async () => {
    const { h } = await rig();
    const a = await addCuelist(h, 'Worship');
    expect(a).toMatchObject({
      number: 1,
      name: 'Worship',
      priority: 0,
      intensityMerge: 'HTP',
      unrecordedFixtures: 'release',
      releaseTimeSec: 2,
      wrap: false,
      masterLevel: 1,
    });
    expect((await addCuelist(h, 'B')).number).toBe(2);
    const c = await addCuelist(h, 'C', {
      number: 50,
      priority: 5,
      intensityMerge: 'LTP',
      wrap: true,
      masterLevel: 0.5,
    });
    expect(c).toMatchObject({
      number: 50,
      priority: 5,
      intensityMerge: 'LTP',
      wrap: true,
      masterLevel: 0.5,
    });
    expect((await h.run('cuelist.create', { name: 'D', number: 50 })).status).toBe(409);
    expect((await h.run('cuelist.create', { name: '' })).status).toBe(400);
    expect((await h.run('cuelist.create', { name: 'E', masterLevel: 2 })).status).toBe(400);
  });

  it('updates settings without touching cues', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    await addCue(h, list.id);
    const updated = await h.ok<CuelistRecord>('cuelist.update', {
      cuelistId: list.id,
      name: 'Renamed',
      number: 7,
      priority: -2,
      intensityMerge: 'LTP',
      unrecordedFixtures: 'hold',
      releaseTimeSec: 5,
      wrap: true,
      masterLevel: 0.25,
    });
    expect(updated).toMatchObject({
      name: 'Renamed',
      number: 7,
      priority: -2,
      intensityMerge: 'LTP',
      unrecordedFixtures: 'hold',
      releaseTimeSec: 5,
      wrap: true,
      masterLevel: 0.25,
    });
    expect(await cuesOf(h, list.id)).toHaveLength(1);
    const other = await addCuelist(h, 'Other');
    expect((await h.run('cuelist.update', { cuelistId: other.id, number: 7 })).status).toBe(409);
    expect((await h.run('cuelist.update', { cuelistId: crypto.randomUUID() })).status).toBe(404);
  });

  it('deletes a cuelist with its cues, and undo restores both', async () => {
    const { h, ids } = await rig();
    const list = await addCuelist(h);
    await addCue(h, list.id, { values: { [ids[0] as string]: { Dimmer: raw(1) } } });
    await addCue(h, list.id);
    await addCue(h, list.id);
    const keep = await addCuelist(h, 'Keep');
    await addCue(h, keep.id);
    const before = await state(h);

    const out = await h.ok<{ deletedCues: number }>('cuelist.delete', { cuelistId: list.id });
    expect(out.deletedCues).toBe(3);
    expect((await h.get(`/cuelists/${list.id}`)).status).toBe(404);
    const rows = h.server.services.catalog.shows.handle(h.show.id);
    expect(
      rows.prepare('SELECT COUNT(*) AS n FROM cues WHERE cuelist_id = ?').get(list.id),
    ).toEqual({ n: 0 });
    expect((await cuesOf(h, keep.id)).length).toBe(1);

    await h.ok('undo');
    expect(await state(h)).toEqual(before);
    expect(await cuesOf(h, list.id)).toHaveLength(3);
    await h.ok('redo');
    expect((await h.get(`/cuelists/${list.id}`)).status).toBe(404);
    await h.ok('undo');
    expect(await state(h)).toEqual(before);
  });

  it('renaming a cuelist keeps its cues (undo too)', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    await addCue(h, list.id);
    await addCue(h, list.id);
    await roundTrip(h, () => h.ok('cuelist.update', { cuelistId: list.id, name: 'New' }));
    expect(await cuesOf(h, list.id)).toHaveLength(2);
  });

  it('duplicates a cuelist with new ids and re-pointed links', async () => {
    const { h, ids } = await rig();
    const list = await addCuelist(h, 'Original', { priority: 3 });
    const c1 = await addCue(h, list.id, { values: { [ids[0] as string]: { Dimmer: raw(1) } } });
    const c2 = await addCue(h, list.id, { link: { cueId: c1.id, loopCount: 2 } });
    const copy = await h.ok<CuelistWithCues>('cuelist.duplicate', { cuelistId: list.id });
    expect(copy).toMatchObject({ name: 'Original copy', number: 2, priority: 3 });
    expect(copy.id).not.toBe(list.id);
    expect(copy.cues.map((c) => c.number)).toEqual(['1', '2']);
    expect(copy.cues.every((c) => c.cuelistId === copy.id)).toBe(true);
    expect(copy.cues.map((c) => c.id)).not.toContain(c1.id);
    expect(copy.cues[0]?.values).toEqual(c1.values);
    expect(copy.cues[1]?.link).toEqual({ cueId: copy.cues[0]?.id, loopCount: 2 });
    // The original is untouched.
    expect((await cuesOf(h, list.id))[1]).toEqual(c2);
    await roundTrip(h, () =>
      h.ok('cuelist.duplicate', { cuelistId: list.id, name: 'Again', number: 40 }),
    );
  });
});

describe('cues', () => {
  it('numbers new cues automatically: append, between neighbours, at the start', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const c1 = await addCue(h, list.id);
    const c2 = await addCue(h, list.id);
    const c3 = await addCue(h, list.id);
    expect([c1, c2, c3].map((c) => c.number)).toEqual(['1', '2', '3']);
    const between = await addCue(h, list.id, { afterCueId: c1.id });
    expect(between.number).toBe('1.5');
    const finer = await addCue(h, list.id, { afterCueId: c1.id });
    expect(finer.number).toBe('1.2');
    const start = await addCue(h, list.id, { atStart: true });
    expect(start.number).toBe('0.5');
    expect((await cuesOf(h, list.id)).map((c) => c.number)).toEqual([
      '0.5',
      '1',
      '1.2',
      '1.5',
      '2',
      '3',
    ]);
    const last = await addCue(h, list.id, { afterCueId: c3.id });
    expect(last.number).toBe('4');
    // After a whole-number gap in the middle of the list.
    await h.ok('cue.move', { cueId: c2.id, number: '10' });
    expect((await addCue(h, list.id)).number).toBe('11');
  });

  it('falls back to two decimals and reports a full gap', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const a = await addCue(h, list.id, { number: '5.1' });
    await addCue(h, list.id, { number: '5.2' });
    expect((await addCue(h, list.id, { afterCueId: a.id })).number).toBe('5.15');
    await addCue(h, list.id, { number: '5.11' });
    const full = await h.run('cue.create', { cuelistId: list.id, afterCueId: a.id });
    expect(full.status).toBe(409);
  });

  it('accepts explicit numbers, normalises them and keeps them unique', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const c = await addCue(h, list.id, { number: '1.50' });
    expect(c.number).toBe('1.5');
    expect((await h.run('cue.create', { cuelistId: list.id, number: '1.5' })).status).toBe(409);
    expect((await h.run('cue.create', { cuelistId: list.id, number: '1.50' })).status).toBe(409);
    expect((await h.run('cue.create', { cuelistId: list.id, number: '1.234' })).status).toBe(400);
    expect((await h.run('cue.create', { cuelistId: list.id, number: '0' })).status).toBe(400);
    // Another cuelist has its own numbers.
    const other = await addCuelist(h, 'Other');
    expect((await addCue(h, other.id, { number: '1.5' })).number).toBe('1.5');
    expect((await h.run('cue.create', { cuelistId: crypto.randomUUID() })).status).toBe(404);
    expect(
      (await h.run('cue.create', { cuelistId: list.id, afterCueId: crypto.randomUUID() })).status,
    ).toBe(404);
  });

  it('stores values, timing, trigger, mode, notes and link', async () => {
    const { h, ids } = await rig();
    const p = (await h.ok<{ preset: Preset }>('preset.record', { category: 'Color' })).preset;
    const list = await addCuelist(h);
    const first = await addCue(h, list.id);
    const cue = await addCue(h, list.id, {
      name: 'Intro',
      notes: 'slow build',
      mode: 'tracking',
      values: {
        [ids[0] as string]: { Dimmer: raw(1), ColorAdd_R: preset(p.id) },
        [ids[1] as string]: { ColorAdd_B: { kind: 'color', color: { r: 0, g: 0, b: 1 } } },
      },
      timing: { fadeSec: 4 },
      trigger: { kind: 'follow', waitSec: 3 },
      link: { cueId: first.id, loopCount: 2 },
      markEnabled: false,
    });
    expect(cue).toMatchObject({
      number: '2',
      name: 'Intro',
      notes: 'slow build',
      mode: 'tracking',
      trigger: { kind: 'follow', waitSec: 3 },
      link: { cueId: first.id, loopCount: 2 },
      markEnabled: false,
      cuelistId: list.id,
    });
    expect(cue.timing).toEqual({ fadeSec: 4 });
    const read = await h.get<CueRecord>(`/cuelists/${list.id}/cues/${cue.id}`);
    expect(read.body).toEqual(cue);
  });

  it('rejects values for unknown fixtures or presets, and links to other cuelists', async () => {
    const { h, ids } = await rig();
    const list = await addCuelist(h);
    const other = await addCuelist(h, 'Other');
    const foreign = await addCue(h, other.id);
    const unknownFixture = await h.run('cue.create', {
      cuelistId: list.id,
      values: { [crypto.randomUUID()]: { Dimmer: raw(1) } },
    });
    expect(unknownFixture.status).toBe(404);
    const unknownPreset = await h.run('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: preset(crypto.randomUUID()) } },
    });
    expect(unknownPreset.status).toBe(404);
    const badLink = await h.run('cue.create', {
      cuelistId: list.id,
      link: { cueId: foreign.id },
    });
    expect(badLink.status).toBe(400);
    expect(
      (await h.run('cue.create', { cuelistId: list.id, link: { cueId: crypto.randomUUID() } }))
        .status,
    ).toBe(404);
    expect(await cuesOf(h, list.id)).toEqual([]);
  });

  it('updates fields, replaces or patches values, and patches timing', async () => {
    const { h, ids } = await rig();
    const [f0, f1] = ids as [string, string];
    const list = await addCuelist(h);
    const cue = await addCue(h, list.id, {
      notes: 'n',
      values: { [f0]: { Dimmer: raw(1), ColorAdd_R: raw(1) } },
      timing: { fadeSec: 3, curve: 'ease' },
    });
    const renamed = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      name: 'Renamed',
      notes: null,
      mode: 'tracking',
      markEnabled: false,
      trigger: { kind: 'wait', waitSec: 1 },
    });
    expect(renamed).toMatchObject({ name: 'Renamed', mode: 'tracking', markEnabled: false });
    expect(renamed.notes).toBeUndefined();
    expect(renamed.trigger).toEqual({ kind: 'wait', waitSec: 1 });

    const patched = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      valuesPatch: {
        remove: [{ fixtureId: f0, attribute: 'ColorAdd_R' }],
        set: { [f1]: { Dimmer: raw(0.5) } },
      },
    });
    expect(patched.values).toEqual({ [f0]: { Dimmer: raw(1) }, [f1]: { Dimmer: raw(0.5) } });
    const emptied = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      valuesPatch: { remove: [{ fixtureId: f0 }] },
    });
    expect(emptied.values).toEqual({ [f1]: { Dimmer: raw(0.5) } });
    const replaced = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      values: { [f0]: { ColorAdd_G: raw(1) } },
    });
    expect(replaced.values).toEqual({ [f0]: { ColorAdd_G: raw(1) } });

    const timed = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      timing: { fadeSec: 6, curve: null },
    });
    expect(timed.timing).toMatchObject({ fadeSec: 6 });
    expect(timed.timing.curve).toBeUndefined();

    expect(
      (await h.run('cue.update', { cueId: cue.id, values: {}, valuesPatch: { set: {} } })).status,
    ).toBe(400);
    expect((await h.run('cue.update', { cueId: crypto.randomUUID(), name: 'x' })).status).toBe(404);
  });

  it('can still edit a cue that holds a dangling reference to a removed fixture', async () => {
    const { h, ids } = await rig();
    const list = await addCuelist(h);
    const cue = await addCue(h, list.id, {
      values: { [ids[0] as string]: { Dimmer: raw(1) }, [ids[1] as string]: { Dimmer: raw(1) } },
    });
    // Another show of the same venue would keep the removed fixture in its cues; simulate that
    // by writing the dangling entry directly.
    const db = h.server.services.catalog.shows.handle(h.show.id);
    const gone = crypto.randomUUID();
    const doc = { ...cue, values: { ...cue.values, [gone]: { Dimmer: raw(1) } } };
    db.prepare('UPDATE cues SET data = ? WHERE id = ?').run(JSON.stringify(doc), cue.id);
    const updated = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      name: 'ok',
      values: doc.values,
    });
    expect(updated.values[gone as never]).toEqual({ Dimmer: raw(1) });
    expect(
      (
        await h.run('cue.update', {
          cueId: cue.id,
          valuesPatch: { set: { [crypto.randomUUID()]: { Dimmer: raw(1) } } },
        })
      ).status,
    ).toBe(404);
  });

  it('moves (renumbers) a cue and rejects duplicate numbers', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const a = await addCue(h, list.id);
    const b = await addCue(h, list.id);
    const moved = await h.ok<CueRecord>('cue.move', { cueId: a.id, number: '2.50' });
    expect(moved.number).toBe('2.5');
    expect((await cuesOf(h, list.id)).map((c) => c.id)).toEqual([b.id, a.id]);
    expect((await h.run('cue.move', { cueId: a.id, number: '2' })).status).toBe(409);
    expect((await h.run('cue.move', { cueId: a.id, number: '2.5' })).status).toBe(200);
    expect((await h.run('cue.update', { cueId: a.id, number: '2' })).status).toBe(409);
  });

  it('sets mode and timing', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const cue = await addCue(h, list.id);
    expect((await h.ok<CueRecord>('cue.setMode', { cueId: cue.id, mode: 'tracking' })).mode).toBe(
      'tracking',
    );
    const timed = await h.ok<CueRecord>('cue.setTiming', {
      cueId: cue.id,
      timing: { fadeSec: 5, curve: 'snap' },
      trigger: { kind: 'follow', waitSec: 0 },
    });
    expect(timed.timing).toEqual({ fadeSec: 5, curve: 'snap' });
    expect(timed.trigger).toEqual({ kind: 'follow', waitSec: 0 });
    const cleared = await h.ok<CueRecord>('cue.setTiming', {
      cueId: cue.id,
      timing: { curve: null },
    });
    expect(cleared.timing).toEqual({ fadeSec: 5 });
    expect((await h.run('cue.setTiming', { cueId: cue.id })).status).toBe(400);
    expect((await h.run('cue.setTiming', { cueId: cue.id, timing: { fadeSec: -1 } })).status).toBe(
      400,
    );
  });

  it('renumbers a whole cuelist and keeps ids and links', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const a = await addCue(h, list.id, { number: '3' });
    const b = await addCue(h, list.id, { number: '3.5', link: { cueId: a.id } });
    const c = await addCue(h, list.id, { number: '10.25' });
    const out = await h.ok<{ cues: CueRecord[] }>('cue.renumber', { cuelistId: list.id });
    expect(out.cues.map((x) => [x.id, x.number])).toEqual([
      [a.id, '1'],
      [b.id, '2'],
      [c.id, '3'],
    ]);
    expect((await cuesOf(h, list.id))[1]?.link?.cueId).toBe(a.id);
    const stepped = await h.ok<{ cues: CueRecord[] }>('cue.renumber', {
      cuelistId: list.id,
      start: '10',
      step: '0.5',
    });
    expect(stepped.cues.map((x) => x.number)).toEqual(['10', '10.5', '11']);
    expect(
      (await h.run('cue.renumber', { cuelistId: list.id, start: '999999', step: '5' })).status,
    ).toBe(400);
    expect((await cuesOf(h, list.id)).map((x) => x.number)).toEqual(['10', '10.5', '11']);
  });

  it('pastes cues between their neighbours and changes cues, all in one undoable step', async () => {
    const { h, ids } = await rig();
    const list = await addCuelist(h);
    const a = await addCue(h, list.id, { number: '1' });
    const b = await addCue(h, list.id, { number: '2' });
    const other = await addCuelist(h);
    const elsewhere = await addCue(h, other.id, { number: '1', name: 'Other' });
    const before = await state(h);
    const out = await h.ok<{ created: CueRecord[]; updated: CueRecord[] }>('cue.paste', {
      cuelistId: list.id,
      afterCueId: a.id,
      insert: [
        { name: 'P1', values: { [ids[0] as string]: { Dimmer: raw(1) } }, timing: { fadeSec: 5 } },
        { name: 'P2', notes: 'note' },
      ],
      update: [{ cueId: b.id, name: 'Renamed', markEnabled: false }],
    });
    expect(out.created.map((c) => [c.name, c.number])).toEqual([
      ['P1', '1.5'],
      ['P2', '1.7'],
    ]);
    expect(out.created[0]?.timing.fadeSec).toBe(5);
    expect(out.updated.map((c) => [c.id, c.name, c.markEnabled])).toEqual([
      [b.id, 'Renamed', false],
    ]);
    expect((await cuesOf(h, list.id)).map((c) => c.name)).toEqual(['', 'P1', 'P2', 'Renamed']);
    // One undo takes all of it back, one redo puts it back.
    expect((await h.ok<{ applied: number }>('undo')).applied).toBe(1);
    expect(await state(h)).toEqual(before);
    await h.ok('redo');
    expect(await cuesOf(h, list.id)).toHaveLength(4);
    // A cue of another cuelist cannot be updated through this one; a bad link fails as a whole.
    expect(
      (
        await h.run('cue.paste', {
          cuelistId: list.id,
          update: [{ cueId: elsewhere.id, name: 'Nope' }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await h.run('cue.paste', {
          cuelistId: list.id,
          insert: [{ name: 'ok' }, { name: 'bad', link: { cueId: elsewhere.id } }],
        })
      ).status,
    ).toBe(400);
    expect(await cuesOf(h, list.id)).toHaveLength(4);
    expect((await h.run('cue.paste', { cuelistId: list.id })).status).toBe(400);
    // At the start, and at the end when no position is given.
    const start = await h.ok<{ created: CueRecord[] }>('cue.paste', {
      cuelistId: list.id,
      atStart: true,
      insert: [{ name: 'First' }],
    });
    expect(start.created[0]?.number).toBe('0.5');
    const end = await h.ok<{ created: CueRecord[] }>('cue.paste', {
      cuelistId: list.id,
      insert: [{ name: 'Last' }],
    });
    expect(Number(end.created[0]?.number)).toBeGreaterThan(2);
  });

  it('deletes cues in bulk and clears links that pointed at them', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const a = await addCue(h, list.id);
    const b = await addCue(h, list.id, { link: { cueId: a.id } });
    const c = await addCue(h, list.id, { link: { cueId: b.id } });
    await h.ok('cue.delete', { cueIds: [a.id] });
    const left = await cuesOf(h, list.id);
    expect(left.map((x) => x.id)).toEqual([b.id, c.id]);
    expect(left[0]?.link).toBeUndefined();
    expect(left[1]?.link?.cueId).toBe(b.id);
    const missing = await h.run('cue.delete', { cueIds: [b.id, crypto.randomUUID()] });
    expect(missing.status).toBe(404);
    expect(await cuesOf(h, list.id)).toHaveLength(2);
    await h.ok('cue.delete', { cueIds: [b.id, c.id] });
    expect(await cuesOf(h, list.id)).toEqual([]);
  });

  it('undoes and redoes every cue command', async () => {
    const { h, ids } = await rig();
    const list = await addCuelist(h);
    const first = await addCue(h, list.id);
    await roundTrip(h, () =>
      h.ok('cue.create', {
        cuelistId: list.id,
        name: 'X',
        values: { [ids[0] as string]: { Dimmer: raw(1) } },
      }),
    );
    const [, second] = await cuesOf(h, list.id);
    await roundTrip(h, () =>
      h.ok('cue.update', { cueId: second?.id, name: 'Y', timing: { fadeSec: 9 } }),
    );
    await roundTrip(h, () => h.ok('cue.move', { cueId: second?.id, number: '1.5' }));
    await roundTrip(h, () => h.ok('cue.setMode', { cueId: second?.id, mode: 'tracking' }));
    await roundTrip(h, () => h.ok('cue.setTiming', { cueId: second?.id, timing: { fadeSec: 2 } }));
    await roundTrip(h, () => h.ok('cue.renumber', { cuelistId: list.id, start: '10' }));
    await roundTrip(h, () =>
      h.ok('cue.paste', { cuelistId: list.id, insert: [{ name: 'P1' }, { name: 'P2' }] }),
    );
    await h.ok('cue.update', { cueId: second?.id, link: { cueId: first.id } });
    await roundTrip(h, () => h.ok('cue.delete', { cueIds: [first.id] }));
    await roundTrip(h, () => h.ok('cue.delete', { cueIds: [second?.id] }));
  });
});

describe('fixture.delete keeps the programming consistent', () => {
  it('removes the fixture from groups, presets and cues in one undoable step', async () => {
    const { h, ids } = await rig();
    const [f0, f1, f2] = ids as [string, string, string];
    await h.ok('group.create', { name: 'All', fixtureIds: [f0, f1, f2] });
    await h.ok('group.create', { name: 'Other', fixtureIds: [f2] });
    await h.ok('preset.record', {
      category: 'Color',
      values: { byFixture: { [f0]: { ColorAdd_R: raw(1) }, [f1]: { ColorAdd_R: raw(0) } } },
    });
    await h.ok('preset.record', {
      category: 'Position',
      scope: 'venue',
      values: { byFixture: { [f0]: { Pan: raw(0.5) } } },
    });
    const list = await addCuelist(h);
    await addCue(h, list.id, { values: { [f0]: { Dimmer: raw(1) }, [f2]: { Dimmer: raw(1) } } });
    await addCue(h, list.id, { values: { [f2]: { Dimmer: raw(1) } } });
    const before = await state(h);

    h.events.length = 0;
    await h.ok('fixture.delete', { ids: [f0, f1] });
    const after = await state(h);
    expect(after.fixtures.map((f) => f.id)).toEqual([f2]);
    expect(after.groups.map((g) => g.members)).toEqual([fixtureMembers(f2), fixtureMembers(f2)]);
    expect(
      after.presets.filter((p) => p.name !== 'House Lights').map((p) => p.values.byFixture),
    ).toEqual([{}, {}]);
    const cues = (await cuesOf(h, list.id)).map((c) => Object.keys(c.values));
    expect(cues).toEqual([[f2], [f2]]);
    // One change event per entity kind, all by the same actor.
    const entities = new Set(h.events.map((e) => e.entity));
    expect(entities).toEqual(new Set(['fixture', 'group', 'preset', 'cue']));
    expect(h.events.every((e) => e.actor.id === h.admin.userId)).toBe(true);

    const undone = await h.ok<{ applied: number; warnings: string[] }>('undo');
    expect(undone).toMatchObject({ applied: 1, warnings: [] });
    expect(await state(h)).toEqual(before);
    await h.ok('redo');
    expect(await state(h)).toEqual(after);
  });

  it('is described in the undo summary', async () => {
    const { h, ids } = await rig();
    await h.ok('group.create', { fixtureIds: ids });
    await h.ok('fixture.delete', { ids: [ids[0]] });
    const history = (await h.get<{ undo: { summary: string }[] }>('/history')).body;
    expect(history.undo[0]?.summary).toBe('Deleted 1 fixture (removed from 1 group)');
  });
});

describe('permissions and Show Lock', () => {
  const calls = (
    listId: string,
    cueId: string,
    groupId: string,
    presetId: string,
  ): [string, unknown][] => [
    ['group.create', {}],
    ['group.update', { groupId, name: 'x' }],
    ['group.delete', { groupId }],
    ['group.record', { fixtureIds: [crypto.randomUUID()] }],
    ['preset.record', { category: 'Color' }],
    ['preset.update', { presetId, name: 'x' }],
    ['preset.delete', { presetId }],
    ['cuelist.create', { name: 'x' }],
    ['cuelist.update', { cuelistId: listId, name: 'x' }],
    ['cuelist.delete', { cuelistId: listId }],
    ['cuelist.duplicate', { cuelistId: listId }],
    ['cue.create', { cuelistId: listId }],
    ['cue.update', { cueId, name: 'x' }],
    ['cue.delete', { cueIds: [cueId] }],
    ['cue.move', { cueId, number: '9' }],
    ['cue.setMode', { cueId, mode: 'tracking' }],
    ['cue.setTiming', { cueId, timing: { fadeSec: 1 } }],
    ['cue.renumber', { cuelistId: listId }],
    ['cue.paste', { cuelistId: listId, insert: [{ name: 'x' }] }],
  ];

  it('Operators cannot program; Programmers and Admins can', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const cue = await addCue(h, list.id);
    const group = await h.ok<Group>('group.create', {});
    const p = (await h.ok<{ preset: Preset }>('preset.record', { category: 'Color' })).preset;
    for (const [name, input] of calls(list.id, cue.id, group.id, p.id)) {
      const op = await h.run(name, input, { cookie: h.operator.cookie });
      expect(op.status, `${name} as operator`).toBe(403);
    }
    // Programmers are not blocked by permissions (some inputs fail for other reasons).
    for (const [name, input] of calls(list.id, cue.id, group.id, p.id).slice(0, 3)) {
      const res = await h.run(name, input, { cookie: h.programmer.cookie });
      expect(res.status, `${name} as programmer`).toBe(200);
    }
    const made = await h.run('cue.create', { cuelistId: list.id }, { cookie: h.programmer.cookie });
    expect(made.status).toBe(200);
    expect(
      (await h.run('cuelist.create', { name: 'P' }, { cookie: h.programmer.cookie })).status,
    ).toBe(200);
    expect(
      (await h.run('preset.record', { category: 'Beam' }, { cookie: h.programmer.cookie })).status,
    ).toBe(200);
    // Operators can still read.
    expect((await h.get('/cuelists', h.operator.cookie)).status).toBe(200);
    expect((await h.get('/groups', h.operator.cookie)).status).toBe(200);
  });

  it('every data command needs an open show', async () => {
    const h = await harness({ openShow: false });
    const res = await h.run('cuelist.create', { name: 'x' });
    expect(res.status).toBe(409);
    expect((await h.get('/cuelists')).status).toBe(409);
  });

  it('Show Lock blocks tokens but not the UI', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const token = await createToken(h.server, h.admin.cookie, { role: 'programmer' });
    await h.ok('show.lock');
    for (const [name, input] of [
      ['cue.create', { cuelistId: list.id }],
      ['group.create', {}],
      ['preset.record', { category: 'Color' }],
      ['cuelist.create', { name: 'x' }],
    ] as [string, unknown][]) {
      expect((await h.run(name, input, { token: token.secret })).status, name).toBe(423);
      expect((await h.run(name, input)).status, `${name} via UI`).toBe(200);
    }
    await h.ok('show.unlock');
    expect(
      (await h.run('cue.create', { cuelistId: list.id }, { token: token.secret })).status,
    ).toBe(200);
  });
});

describe('show.changes events', () => {
  it('announces creates, updates and deletes with actor, ids and parent', async () => {
    const { h } = await rig();
    h.events.length = 0;
    const list = await addCuelist(h);
    const cue = await addCue(h, list.id);
    await h.ok('cue.update', { cueId: cue.id, name: 'Intro' }, { cookie: h.programmer.cookie });
    await h.ok('cue.delete', { cueIds: [cue.id] });

    const mine = (e: ShowChangeEvent) => e.entity === 'cuelist' || e.entity === 'cue';
    const events = h.events.filter(mine);
    expect(events.map((e) => [e.entity, e.op])).toEqual([
      ['cuelist', 'create'],
      ['cue', 'create'],
      ['cue', 'update'],
      ['cue', 'delete'],
    ]);
    expect(events[0]).toMatchObject({ ids: [list.id], showId: h.show.id });
    expect(events[1]).toMatchObject({ ids: [cue.id], parentId: list.id, showId: h.show.id });
    expect(events[1]?.patch).toEqual([{ op: 'add', path: '', value: cue }]);
    expect(events[2]).toMatchObject({
      ids: [cue.id],
      parentId: list.id,
      actor: { id: h.programmer.userId },
      patch: [{ op: 'replace', path: '/name', value: 'Intro' }],
    });
    expect(events[3]).toMatchObject({ ids: [cue.id], patch: [], parentId: list.id });
    expect(events[0]?.actor.id).toBe(h.admin.userId);
  });

  it('announces groups and venue presets for the venue, show presets for the show', async () => {
    const { h } = await rig();
    h.events.length = 0;
    const g = await h.ok<Group>('group.create', {});
    const v = (
      await h.ok<{ preset: Preset }>('preset.record', { category: 'Color', scope: 'venue' })
    ).preset;
    const s = (
      await h.ok<{ preset: Preset }>('preset.record', { category: 'Color', scope: 'show' })
    ).preset;
    const find = (id: string) => h.events.find((e) => e.ids.includes(id));
    expect(find(g.id)).toMatchObject({ entity: 'group', op: 'create', venueId: h.venue.id });
    expect(find(v.id)).toMatchObject({ entity: 'preset', op: 'create', venueId: h.venue.id });
    const showEvent = find(s.id);
    expect(showEvent).toMatchObject({ entity: 'preset', op: 'create', showId: h.show.id });
    expect(showEvent?.venueId ?? null).toBeNull();
  });

  it('collapses a renumber into one event per distinct patch and sends undo as events', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    await addCue(h, list.id, { number: '5' });
    await addCue(h, list.id, { number: '6' });
    h.events.length = 0;
    await h.ok('cue.renumber', { cuelistId: list.id });
    const cueEvents = h.events.filter((e) => e.entity === 'cue');
    expect(cueEvents.flatMap((e) => e.ids)).toHaveLength(2);
    expect(cueEvents.every((e) => e.op === 'update' && e.parentId === list.id)).toBe(true);
    h.events.length = 0;
    await h.ok('undo');
    expect(h.events.filter((e) => e.entity === 'cue').flatMap((e) => e.ids)).toHaveLength(2);
  });
});

describe('REST resources', () => {
  it('manages groups', async () => {
    const { h, ids } = await rig();
    const created = await api<Group>(h.server, 'POST', v1('/groups'), {
      cookie: h.admin.cookie,
      body: { name: 'Front', fixtureIds: ids },
    });
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect((await h.get<Group>(`/groups/${id}`)).body.name).toBe('Front');
    const patched = await api<Group>(h.server, 'PATCH', v1(`/groups/${id}`), {
      cookie: h.admin.cookie,
      body: { name: 'Back', color: '#112233' },
    });
    expect(patched.body).toMatchObject({ name: 'Back', color: '#112233' });
    expect(
      (await api(h.server, 'DELETE', v1(`/groups/${id}`), { cookie: h.admin.cookie })).status,
    ).toBe(200);
    expect((await h.get(`/groups/${id}`)).status).toBe(404);
    expect(
      (await api(h.server, 'POST', v1('/groups'), { cookie: h.operator.cookie, body: {} })).status,
    ).toBe(403);
  });

  it('manages presets', async () => {
    const { h } = await rig();
    const created = await api<{ preset: Preset; created: boolean }>(
      h.server,
      'POST',
      v1('/presets'),
      {
        cookie: h.admin.cookie,
        body: { category: 'Color', name: 'Red' },
      },
    );
    expect(created.status).toBe(201);
    const id = created.body.preset.id;
    expect((await h.get<Preset>(`/presets/${id}`)).body.name).toBe('Red');
    const patched = await api<Preset>(h.server, 'PATCH', v1(`/presets/${id}`), {
      cookie: h.admin.cookie,
      body: { name: 'Crimson' },
    });
    expect(patched.body.name).toBe('Crimson');
    const deleted = await api<{ references: { cues: number } }>(
      h.server,
      'DELETE',
      v1(`/presets/${id}`),
      {
        cookie: h.admin.cookie,
        query: { mode: 'unlink' },
      },
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body.references.cues).toBe(0);
    expect((await h.get(`/presets/${id}`)).status).toBe(404);
  });

  it('manages cuelists and cues, with cues sorted by number', async () => {
    const { h } = await rig();
    const post = (url: string, body: unknown) =>
      api<never>(h.server, 'POST', v1(url), { cookie: h.admin.cookie, body });
    const list = (await post('/cuelists', { name: 'Service' })).body as CuelistRecord;
    expect((await post('/cuelists', { name: 'Dupe', number: list.number })).status).toBe(409);
    for (const number of ['10', '2', '1.5']) {
      const res = await post(`/cuelists/${list.id}/cues`, { number, name: `Cue ${number}` });
      expect(res.status).toBe(201);
    }
    const full = (await h.get<CuelistWithCues>(`/cuelists/${list.id}`)).body;
    expect(full.cues.map((c) => c.number)).toEqual(['1.5', '2', '10']);
    const summary = (
      await h.get<(CuelistRecord & { cueCount: number; cues?: unknown })[]>('/cuelists')
    ).body;
    const mine = summary.find((l) => l.id === list.id);
    expect(mine?.cueCount).toBe(3);
    expect(mine?.cues).toBeUndefined();
    const withCues = (await h.get<{ id: string; cues?: CueRecord[] }[]>('/cuelists?include=cues'))
      .body;
    expect(withCues.find((l) => l.id === list.id)?.cues).toHaveLength(3);

    const cue = full.cues[1] as CueRecord;
    expect((await h.get<CueRecord>(`/cuelists/${list.id}/cues/${cue.id}`)).body.name).toBe('Cue 2');
    const patched = await api<CueRecord>(
      h.server,
      'PATCH',
      v1(`/cuelists/${list.id}/cues/${cue.id}`),
      {
        cookie: h.admin.cookie,
        body: { name: 'Renamed', timing: { fadeSec: 8 } },
      },
    );
    expect(patched.body).toMatchObject({ name: 'Renamed' });
    expect(patched.body.timing.fadeSec).toBe(8);

    // A cue is only reachable through its own cuelist.
    const other = (await post('/cuelists', { name: 'Other' })).body as CuelistRecord;
    expect((await h.get(`/cuelists/${other.id}/cues/${cue.id}`)).status).toBe(404);
    expect(
      (
        await api(h.server, 'PATCH', v1(`/cuelists/${other.id}/cues/${cue.id}`), {
          cookie: h.admin.cookie,
          body: { name: 'x' },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(h.server, 'DELETE', v1(`/cuelists/${other.id}/cues/${cue.id}`), {
          cookie: h.admin.cookie,
        })
      ).status,
    ).toBe(404);

    expect(
      (
        await api(h.server, 'DELETE', v1(`/cuelists/${list.id}/cues/${cue.id}`), {
          cookie: h.admin.cookie,
        })
      ).status,
    ).toBe(200);
    expect((await h.get<CueRecord[]>(`/cuelists/${list.id}/cues`)).body).toHaveLength(2);
    expect((await h.get(`/cuelists/${crypto.randomUUID()}/cues`)).status).toBe(404);
    const dup = await post(`/cuelists/${list.id}/duplicate`, {});
    expect(dup.status).toBe(201);
    expect((dup.body as CuelistWithCues).cues).toHaveLength(2);

    const patchedList = await api<CuelistRecord>(h.server, 'PATCH', v1(`/cuelists/${list.id}`), {
      cookie: h.admin.cookie,
      body: { wrap: true },
    });
    expect(patchedList.body.wrap).toBe(true);
    expect(
      (await api(h.server, 'DELETE', v1(`/cuelists/${list.id}`), { cookie: h.admin.cookie }))
        .status,
    ).toBe(200);
    expect((await h.get(`/cuelists/${list.id}`)).status).toBe(404);
  });

  it('validates request bodies', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const bad = await api(h.server, 'POST', v1(`/cuelists/${list.id}/cues`), {
      cookie: h.admin.cookie,
      body: { number: '1.234' },
    });
    expect(bad.status).toBe(400);
    const both = await api(h.server, 'POST', v1(`/cuelists/${list.id}/cues`), {
      cookie: h.admin.cookie,
      body: { number: '1', atStart: true },
    });
    expect(both.status).toBe(400);
  });

  it('rejects the old split-timing fields with an error that names fadeSec', async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    const cue = await addCue(h, list.id);
    for (const old of ['fadeInSec', 'fadeOutSec', 'delayInSec', 'delayOutSec', 'byCategory']) {
      const viaCommand = await h.run('cue.setTiming', { cueId: cue.id, timing: { [old]: 1 } });
      expect(viaCommand.status).toBe(400);
      expect(JSON.stringify(viaCommand.body)).toContain('fadeSec');
      const viaUpdate = await h.run('cue.update', { cueId: cue.id, timing: { [old]: 1 } });
      expect(viaUpdate.status).toBe(400);
      expect(JSON.stringify(viaUpdate.body)).toContain('fadeSec');
    }
    const viaRest = await api(h.server, 'POST', v1(`/cuelists/${list.id}/cues`), {
      cookie: h.admin.cookie,
      body: { timing: { fadeInSec: 3, fadeOutSec: 1 } },
    });
    expect(viaRest.status).toBe(400);
    expect(JSON.stringify(viaRest.body)).toContain('fadeSec');
    // Nothing was stored.
    expect((await h.get<CueRecord>(`/cuelists/${list.id}/cues/${cue.id}`)).body.timing).toEqual({
      fadeSec: 2,
    });
  });

  it('shows up in OpenAPI', async () => {
    const { h } = await rig();
    const doc = (
      await api<{ paths: Record<string, Record<string, { 'x-beacon-permission'?: string }>> }>(
        h.server,
        'GET',
        v1('/openapi.json'),
      )
    ).body;
    const paths = Object.keys(doc.paths);
    for (const p of [
      '/groups',
      '/groups/{id}',
      '/presets',
      '/presets/{id}',
      '/cuelists',
      '/cuelists/{id}',
      '/cuelists/{id}/duplicate',
      '/cuelists/{id}/cues',
      '/cuelists/{id}/cues/{cueId}',
      '/shows/{id}/snapshots/{sid}/restore',
      '/commands/group.record',
      '/commands/preset.record',
      '/commands/preset.delete',
      '/commands/cuelist.duplicate',
      '/commands/cue.create',
      '/commands/cue.renumber',
      '/commands/snapshot.restore',
      '/commands/venue.setHouseLook',
    ]) {
      expect(paths, p).toContain(p);
    }
    expect(doc.paths['/commands/cue.update']?.['post']).toMatchObject({
      'x-beacon-permission': 'program.edit',
      'x-beacon-undoable': true,
    });
    expect(Object.keys(doc.paths['/cuelists/{id}/cues/{cueId}'] ?? {}).sort()).toEqual([
      'delete',
      'get',
      'patch',
    ]);
  });
});

describe('undo is per actor', () => {
  it("one user's undo never reverses another user's cue edit", async () => {
    const { h } = await rig();
    const list = await addCuelist(h);
    await h.ok('cue.create', { cuelistId: list.id, name: 'mine' }, { cookie: h.admin.cookie });
    await h.ok(
      'cue.create',
      { cuelistId: list.id, name: 'theirs' },
      { cookie: h.programmer.cookie },
    );
    await h.ok('undo', {}, { cookie: h.admin.cookie });
    expect((await cuesOf(h, list.id)).map((c) => c.name)).toEqual(['theirs']);
  });
});
