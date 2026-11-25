import { join } from 'node:path';
import Database from 'better-sqlite3';
import { fixtureSchema, newId } from '@beacon/core';
import type { Fixture, FixtureProfile, FixtureProfileId } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { VENUE_MIGRATIONS } from '../src/db/migrations.js';
import { openDatabase } from '../src/db/migrate.js';
import { api, createToken, disposeAll, makeTempDir, v1 } from './helpers.js';
import { addFixtures, harness, movingHead, rgbwPar } from './rig-helpers.js';

afterEach(disposeAll);

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}
interface FixturesOut {
  fixtures: Fixture[];
  warnings: string[];
}

describe('profile commands', () => {
  it('adds a profile once and dedupes by id and by source + sourceRef + revision', async () => {
    const h = await harness();
    const par = rgbwPar({ source: 'ofl', sourceRef: 'acme/par', revision: '3' });
    const first = await h.ok<{ created: boolean }>('profile.add', par);
    expect(first.created).toBe(true);
    const again = await h.ok<{ created: boolean }>('profile.add', par);
    expect(again.created).toBe(false);

    // Same source/ref/revision under a new id: the existing profile is returned.
    const copy = rgbwPar({ source: 'ofl', sourceRef: 'acme/par', revision: '3' });
    const dedupe = await h.ok<{ created: boolean; profile: FixtureProfile }>('profile.add', copy);
    expect(dedupe).toMatchObject({ created: false, profile: { id: par.id } });
    // A new revision is a new profile.
    const rev4 = rgbwPar({ source: 'ofl', sourceRef: 'acme/par', revision: '4' });
    expect((await h.ok<{ created: boolean }>('profile.add', rev4)).created).toBe(true);
    expect((await h.get<FixtureProfile[]>('/profiles')).body).toHaveLength(2);

    // Same id, different content: refused.
    const clash = await h.run<ErrorBody>('profile.add', { ...par, model: 'Other' });
    expect(clash.status).toBe(409);
  });

  it('rejects duplicate mode ids and needs an open show', async () => {
    const h = await harness({ openShow: false });
    expect((await h.run<ErrorBody>('profile.add', rgbwPar())).status).toBe(409);
    await h.ok('show.open', { showId: h.show.id });
    const par = rgbwPar();
    const dup = { ...par, modes: [par.modes[0], { ...par.modes[1], id: par.modes[0]?.id }] };
    expect((await h.run('profile.add', dup)).status).toBe(400);
  });

  it('updates fields, protects modes in use and checks footprint growth', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [f1, f2] = await addFixtures(h, par, { count: 2, universe: 1, startAddress: 509 });
    expect(f1?.patch).toEqual({ universe: 1, address: 509 });
    expect(f2?.patch).toEqual({ universe: 2, address: 1 });

    const renamed = await h.ok<{ profile: FixtureProfile }>('profile.update', {
      profileId: par.id,
      changes: { model: 'RGBW Par v2', rdm: { manufacturerId: 1, modelId: 2 } },
    });
    expect(renamed.profile.model).toBe('RGBW Par v2');
    expect(renamed.profile.revision).toBe('1');
    const cleared = await h.ok<{ profile: FixtureProfile }>('profile.update', {
      profileId: par.id,
      changes: { rdm: null },
    });
    expect(cleared.profile.rdm).toBeUndefined();

    // Removing the mode the fixtures use.
    const removed = await h.run<ErrorBody>('profile.update', {
      profileId: par.id,
      changes: { modes: [par.modes[1]] },
    });
    expect(removed.status).toBe(409);
    expect(removed.body.error.message).toContain('Par 1');

    // Growing the 4ch mode to 8 channels pushes the fixture at 509 past 512.
    const grown = structuredClone(par.modes);
    (grown[0] as { footprint: number }).footprint = 8;
    const overflow = await h.run<ErrorBody>('profile.update', {
      profileId: par.id,
      changes: { modes: grown },
    });
    expect(overflow.status).toBe(409);
    expect((await h.get<FixtureProfile>(`/profiles/${par.id}`)).body.modes[0]?.footprint).toBe(4);
  });

  it('warns when a larger footprint creates overlaps', async () => {
    const h = await harness();
    const par = rgbwPar();
    await addFixtures(h, par, { count: 2, universe: 1, startAddress: 1 });
    const grown = structuredClone(par.modes);
    (grown[0] as { footprint: number }).footprint = 6;
    const res = await h.ok<{ warnings: string[] }>('profile.update', {
      profileId: par.id,
      changes: { modes: grown },
    });
    expect(res.warnings.join(' ')).toMatch(/overlap/);
  });

  it('deletes a profile only when no fixture uses it', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [fixture] = await addFixtures(h, par);
    const blocked = await h.run<ErrorBody>('profile.delete', { profileId: par.id });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details?.['fixtures']).toEqual([
      { id: fixture?.id, number: 1, name: 'Par 1' },
    ]);
    await h.ok('fixture.delete', { ids: [fixture?.id] });
    expect(await h.ok('profile.delete', { profileId: par.id })).toEqual({
      profileId: par.id,
      deleted: true,
    });
    expect((await h.run('profile.delete', { profileId: par.id })).status).toBe(404);
  });
});

describe('fixture.add', () => {
  it('numbers, names and positions a batch', async () => {
    const h = await harness();
    const par = rgbwPar();
    await h.ok('profile.add', par);
    const out = await h.ok<FixturesOut>('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 3,
      startNumber: 101,
      numberStep: 2,
      name: 'Wash {n}',
      position: { x: 1, y: 2, z: 5 },
      spacing: { x: 1.5, y: 0, z: 0 },
      tags: ['wash'],
    });
    expect(out.fixtures.map((f) => [f.number, f.name, f.patch])).toEqual([
      [101, 'Wash 101', null],
      [103, 'Wash 103', null],
      [105, 'Wash 105', null],
    ]);
    expect(out.fixtures.map((f) => f.position.x)).toEqual([1, 2.5, 4]);
    expect(out.fixtures[0]?.tags).toEqual(['wash']);

    // Default number: highest + 1; a template without a placeholder gets one for batches.
    const next = await h.ok<FixturesOut>('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 2,
      name: 'Back',
    });
    expect(next.fixtures.map((f) => [f.number, f.name])).toEqual([
      [106, 'Back 106'],
      [107, 'Back 107'],
    ]);
    expect((await h.fixtures()).map((f) => f.number)).toEqual([101, 103, 105, 106, 107]);
  });

  it('patches sequentially by footprint and continues in the next universe', async () => {
    const h = await harness();
    const head = movingHead();
    const out = await addFixtures(h, head, {
      count: 4,
      universe: 1,
      startAddress: 481,
    });
    expect(out.map((f) => f.patch)).toEqual([
      { universe: 1, address: 481 },
      { universe: 1, address: 497 },
      { universe: 2, address: 1 },
      { universe: 2, address: 17 },
    ]);
    const warn = await h.ok<FixturesOut>('fixture.add', {
      profileId: head.id,
      modeId: head.modes[0]?.id,
      count: 1,
      universe: 3,
      startAddress: 1,
    });
    expect(warn.warnings).toEqual([]);
  });

  it('rejects a batch that does not fit without wrapping, and a lone universe', async () => {
    const h = await harness();
    const par = rgbwPar();
    await h.ok('profile.add', par);
    const base = { profileId: par.id, modeId: par.modes[0]?.id };
    const overflow = await h.run<ErrorBody>('fixture.add', {
      ...base,
      count: 2,
      universe: 1,
      startAddress: 509,
      wrapUniverses: false,
    });
    expect(overflow.status).toBe(409);
    const first = await h.run<ErrorBody>('fixture.add', {
      ...base,
      universe: 1,
      startAddress: 511,
    });
    expect(first.status).toBe(409);
    expect(first.body.error.message).toMatch(/512/);
    expect((await h.run('fixture.add', { ...base, universe: 1 })).status).toBe(400);
    expect(await h.fixtures()).toEqual([]);
  });

  it('refuses an overlap anywhere in a batch, and never moves anything to make room', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [blocker] = await addFixtures(h, par, { universe: 1, startAddress: 10, name: 'Blocker' });
    // Three 4-channel fixtures from 1 take 1-4, 5-8, 9-12: the third is the one that hits 10.
    const batch = await h.run<ErrorBody>('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 3,
      universe: 1,
      startAddress: 1,
    });
    expect(batch.status).toBe(409);
    expect(batch.body.error.message).toContain('Blocker');
    // Nothing was created and the fixture that was there did not move.
    const after = await h.fixtures();
    expect(after).toHaveLength(1);
    expect(after[0]?.patch).toEqual({ universe: 1, address: 10 });
    expect(after[0]?.id).toBe(blocker?.id);
    // Past 512 without wrapping is refused too, even for a batch that starts in range.
    const past = await h.run<ErrorBody>('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 3,
      universe: 1,
      startAddress: 505,
      wrapUniverses: false,
    });
    expect(past.status).toBe(409);
    expect(await h.fixtures()).toHaveLength(1);
  });

  it('rejects overlaps (listing them) unless allowOverlap, and unknown profile or mode', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [first] = await addFixtures(h, par, { universe: 1, startAddress: 10 });
    const base = { profileId: par.id, modeId: par.modes[0]?.id, universe: 1, startAddress: 12 };
    const clash = await h.run<ErrorBody>('fixture.add', base);
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toContain('Par 1');
    expect(clash.body.error.details?.['overlaps']).toHaveLength(1);
    expect(await h.fixtures()).toHaveLength(1);

    const allowed = await h.ok<FixturesOut>('fixture.add', { ...base, allowOverlap: true });
    expect(allowed.warnings.join(' ')).toMatch(/Overlap allowed/);
    // Identical double-patching is the typical intentional case.
    await h.ok('fixture.add', {
      ...base,
      startAddress: 10,
      allowOverlap: true,
    });
    expect(first?.patch).toEqual({ universe: 1, address: 10 });

    expect(
      (
        await h.run('fixture.add', {
          profileId: newId<FixtureProfileId>(),
          modeId: par.modes[0]?.id,
        })
      ).status,
    ).toBe(404);
    expect((await h.run('fixture.add', { profileId: par.id, modeId: newId() })).status).toBe(404);
  });

  it('refuses a number that is taken and leaves nothing behind', async () => {
    const h = await harness();
    const par = rgbwPar();
    await addFixtures(h, par, { startNumber: 3 });
    const res = await h.run<ErrorBody>('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 5,
      startNumber: 1,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('3');
    expect((await h.fixtures()).map((f) => f.number)).toEqual([3]);
  });

  it('warns about universes with no output', async () => {
    const h = await harness();
    const par = rgbwPar();
    await h.ok('profile.add', par);
    const out = await h.ok<FixturesOut>('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      universe: 40,
      startAddress: 1,
    });
    expect(out.warnings.join(' ')).toMatch(/Universe 40 has no output/);
  });
});

describe('fixture.update, patch, unpatch', () => {
  it('updates fields in bulk, clears notes and tags, and keeps numbers unique', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [a, b, c] = await addFixtures(h, par, { count: 3, tags: ['x'], notes: 'hi' });
    const out = await h.ok<FixturesOut>('fixture.update', {
      updates: [
        { id: a?.id, name: 'Left', invertPan: true, panOffsetDeg: 5, dimmerCurve: 'square' },
        { id: b?.id, notes: null, tags: null },
      ],
    });
    expect(out.fixtures[0]).toMatchObject({
      name: 'Left',
      invertPan: true,
      panOffsetDeg: 5,
      dimmerCurve: 'square',
    });
    expect(out.fixtures[1]?.notes).toBeUndefined();
    expect(out.fixtures[1]?.tags).toBeUndefined();

    const taken = await h.run<ErrorBody>('fixture.update', {
      updates: [
        { id: a?.id, name: 'Changed too' },
        { id: c?.id, number: 1 },
      ],
    });
    expect(taken.status).toBe(409);
    expect((await h.fixtures())[0]?.name).toBe('Left'); // atomic: second update did not apply

    // Swapping two numbers in one call is fine.
    await h.ok('fixture.update', {
      updates: [
        { id: a?.id, number: 2 },
        { id: b?.id, number: 1 },
      ],
    });
    expect((await h.fixtures()).map((f) => f.id)).toEqual([b?.id, a?.id, c?.id]);
    expect((await h.run('fixture.update', { updates: [{ id: newId(), name: 'x' }] })).status).toBe(
      404,
    );
    expect(
      (await h.run('fixture.update', { updates: [{ id: a?.id }, { id: a?.id }] })).status,
    ).toBe(400);
  });

  it('re-validates the patch when the mode changes', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [a, b] = await addFixtures(h, par, { count: 2 });
    await h.ok('fixture.patch', {
      assignments: [
        { id: a?.id, universe: 1, address: 505 },
        { id: b?.id, universe: 2, address: 1 },
      ],
    });
    // `a` at 505 (4ch) -> 8ch ends at 512: fits.
    const ok = await h.ok<FixturesOut>('fixture.update', {
      updates: [{ id: a?.id, modeId: par.modes[1]?.id }],
    });
    expect(ok.fixtures[0]?.modeId).toBe(par.modes[1]?.id);

    const [c] = (
      await h.ok<FixturesOut>('fixture.add', {
        profileId: par.id,
        modeId: par.modes[0]?.id,
        universe: 1,
        startAddress: 1,
      })
    ).fixtures;
    await h.ok('fixture.patch', { assignments: [{ id: b?.id, universe: 1, address: 5 }] });
    // c (1-4) growing to 8 channels now overlaps b (5-8).
    const overlap = await h.run<ErrorBody>('fixture.update', {
      updates: [{ id: c?.id, modeId: par.modes[1]?.id }],
    });
    expect(overlap.status).toBe(409);
    await h.ok('fixture.update', {
      updates: [{ id: c?.id, modeId: par.modes[1]?.id }],
      allowOverlap: true,
    });
    // Overflow is never allowed, not even with allowOverlap.
    await h.ok('fixture.patch', {
      assignments: [{ id: b?.id, universe: 1, address: 509 }],
      allowOverlap: true,
    });
    const over = await h.run<ErrorBody>('fixture.update', {
      updates: [{ id: b?.id, modeId: par.modes[1]?.id }],
      allowOverlap: true,
    });
    expect(over.status).toBe(409);
    expect(
      (await h.run('fixture.update', { updates: [{ id: a?.id, modeId: newId() }] })).status,
    ).toBe(404);
  });

  it('changes name, number, mode and address in one call: validated together, one undo step', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [a, b] = await addFixtures(h, par, { count: 2, universe: 1, startAddress: 1 });
    // a at 1-4, b at 5-8. One call: a grows to 8 channels AND moves to 9 (fits only together).
    await h.ok('fixture.update', {
      updates: [
        {
          id: a?.id,
          name: 'Front',
          number: 77,
          modeId: par.modes[1]?.id,
          patch: { universe: 1, address: 9 },
        },
      ],
    });
    const after = (await h.get<Fixture[]>('/fixtures')).body.find((f) => f.id === a?.id);
    expect(after).toMatchObject({
      name: 'Front',
      number: 77,
      modeId: par.modes[1]?.id,
      patch: { universe: 1, address: 9 },
    });
    // Undo restores every field at once.
    expect((await h.ok<{ applied: number }>('undo')).applied).toBe(1);
    const undone = (await h.get<Fixture[]>('/fixtures')).body.find((f) => f.id === a?.id);
    expect(undone).toMatchObject({ modeId: par.modes[0]?.id, patch: { universe: 1, address: 1 } });
    expect(undone?.name).toBe(a?.name);

    // An address on top of b is refused with the overlap, and nothing changes (not even the name).
    const clash = await h.run<ErrorBody>('fixture.update', {
      updates: [{ id: a?.id, name: 'Nope', patch: { universe: 1, address: 5 } }],
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error.details).toHaveProperty('overlaps');
    expect((await h.get<Fixture[]>('/fixtures')).body.find((f) => f.id === a?.id)?.name).toBe(
      a?.name,
    );
    // Past 512 is refused too; null unpatches.
    expect(
      (
        await h.run('fixture.update', {
          updates: [{ id: b?.id, patch: { universe: 1, address: 510 } }],
        })
      ).status,
    ).toBe(409);
    await h.ok('fixture.update', { updates: [{ id: b?.id, patch: null }] });
    expect(
      (await h.get<Fixture[]>('/fixtures')).body.find((f) => f.id === b?.id)?.patch,
    ).toBeNull();
  });

  it('patches explicitly and sequentially, and unpatches', async () => {
    const h = await harness();
    const par = rgbwPar();
    const fixtures = await addFixtures(h, par, { count: 4 });
    const ids = fixtures.map((f) => f.id);
    const explicit = await h.ok<FixturesOut>('fixture.patch', {
      assignments: [
        { id: ids[0], universe: 2, address: 100 },
        { id: ids[1], universe: 2, address: 104 },
      ],
    });
    expect(explicit.fixtures.map((f) => f.patch?.address)).toEqual([100, 104]);

    const seq = await h.ok<FixturesOut>('fixture.patch', {
      sequential: { ids: [ids[3], ids[2]], universe: 3, address: 1, gap: 2 },
    });
    expect(seq.fixtures.map((f) => [f.number, f.patch])).toEqual([
      [4, { universe: 3, address: 1 }],
      [3, { universe: 3, address: 7 }],
    ]);

    const clash = await h.run<ErrorBody>('fixture.patch', {
      assignments: [{ id: ids[2], universe: 2, address: 102 }],
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error.details?.['overlaps']).toBeDefined();
    expect(
      (
        await h.run('fixture.patch', {
          assignments: [{ id: ids[2], universe: 2, address: 102 }],
          allowOverlap: true,
        })
      ).status,
    ).toBe(200);

    const bad = await h.run('fixture.patch', {
      assignments: [{ id: ids[0], universe: 1, address: 1 }],
      sequential: { ids: [ids[1]], universe: 1, address: 1 },
    });
    expect(bad.status).toBe(400);
    expect((await h.run('fixture.patch', {})).status).toBe(400);

    const un = await h.ok<FixturesOut>('fixture.unpatch', { ids: [ids[0], ids[1]] });
    expect(un.fixtures.every((f) => f.patch === null)).toBe(true);
    expect((await h.get<Fixture[]>('/fixtures?universe=2')).body.map((f) => f.number)).toEqual([3]);
  });

  it('is atomic: one bad item leaves every fixture untouched', async () => {
    const h = await harness();
    const par = rgbwPar();
    const fixtures = await addFixtures(h, par, { count: 3, universe: 1, startAddress: 1 });
    const before = await h.fixtures();
    const res = await h.run('fixture.patch', {
      assignments: [
        { id: fixtures[0]?.id, universe: 5, address: 1 },
        { id: fixtures[1]?.id, universe: 5, address: 511 },
      ],
    });
    expect(res.status).toBe(409);
    expect(await h.fixtures()).toEqual(before);
    const del = await h.run('fixture.delete', { ids: [fixtures[0]?.id, newId()] });
    expect(del.status).toBe(404);
    expect(await h.fixtures()).toEqual(before);
  });
});

describe('fixture.move, delete, renumber', () => {
  it('moves with partial vectors and deletes in bulk', async () => {
    const h = await harness();
    const [a, b] = await addFixtures(h, rgbwPar(), {
      count: 2,
      position: { x: 1, y: 1, z: 4 },
    });
    const moved = await h.ok<{ ids: string[] }>('fixture.move', {
      moves: [
        { id: a?.id, position: { x: 3, y: 5 } },
        { id: b?.id, rotation: { z: 90 } },
      ],
    });
    expect(moved.ids).toEqual([a?.id, b?.id]);
    const [fa, fb] = await h.fixtures();
    expect(fa?.position).toEqual({ x: 3, y: 5, z: 4 });
    expect(fb?.rotation).toEqual({ x: 0, y: 0, z: 90 });
    expect(fb?.position).toEqual({ x: 1, y: 1, z: 4 });
    expect(
      (await h.run('fixture.move', { moves: [{ id: newId(), position: { x: 1 } }] })).status,
    ).toBe(404);

    await h.ok('fixture.delete', { ids: [a?.id, b?.id] });
    expect(await h.fixtures()).toEqual([]);
  });

  it('renumbers an ordered block, even onto its own numbers', async () => {
    const h = await harness();
    const fixtures = await addFixtures(h, rgbwPar(), { count: 4 });
    const reversed = [...fixtures].reverse().map((f) => f.id);
    await h.ok('fixture.renumber', { ids: reversed, start: 10, step: 10 });
    expect((await h.fixtures()).map((f) => [f.number, f.name])).toEqual([
      [10, 'Par 4'],
      [20, 'Par 3'],
      [30, 'Par 2'],
      [40, 'Par 1'],
    ]);
    // Shift the block by one: 10->11, 20->12 would clash with itself if checked step by step.
    const ordered = (await h.fixtures()).map((f) => f.id);
    await h.ok('fixture.renumber', { ids: ordered, start: 20, step: 10 });
    expect((await h.fixtures()).map((f) => f.number)).toEqual([20, 30, 40, 50]);
    const clash = await h.run('fixture.renumber', { ids: [ordered[0]], start: 30 });
    expect(clash.status).toBe(409);
  });
});

describe('permissions', () => {
  it('Operator cannot edit anything, Programmer manages profiles only, Admin everything', async () => {
    const h = await harness();
    const par = rgbwPar();
    const fixtureId = newId();
    const profileCalls: [string, unknown][] = [
      ['profile.add', par],
      ['profile.update', { profileId: par.id, changes: {} }],
      ['profile.delete', { profileId: par.id }],
    ];
    const fixtureCalls: [string, unknown][] = [
      ['fixture.add', { profileId: par.id, modeId: par.modes[0]?.id }],
      ['fixture.update', { updates: [{ id: fixtureId }] }],
      ['fixture.patch', { assignments: [{ id: fixtureId, universe: 1, address: 1 }] }],
      ['fixture.unpatch', { ids: [fixtureId] }],
      ['fixture.move', { moves: [{ id: fixtureId }] }],
      ['fixture.delete', { ids: [fixtureId] }],
      ['fixture.renumber', { ids: [fixtureId], start: 1 }],
    ];
    for (const [name, body] of [...profileCalls, ...fixtureCalls]) {
      expect((await h.run(name, body, { cookie: h.operator.cookie })).status, name).toBe(403);
    }
    for (const [name, body] of fixtureCalls) {
      expect((await h.run(name, body, { cookie: h.programmer.cookie })).status, name).toBe(403);
    }
    // Programmer: library.edit lets them add, update and delete profiles.
    expect((await h.run('profile.add', par, { cookie: h.programmer.cookie })).status).toBe(200);
    expect(
      (
        await h.run(
          'profile.update',
          { profileId: par.id, changes: { model: 'P2' } },
          { cookie: h.programmer.cookie },
        )
      ).status,
    ).toBe(200);
    expect(
      (await h.run('profile.delete', { profileId: par.id }, { cookie: h.programmer.cookie }))
        .status,
    ).toBe(200);
    // Admin passes the permission gate on all of them (a 404 means the handler ran).
    for (const [name, body] of fixtureCalls) {
      expect((await h.run(name, body)).status, name).not.toBe(403);
    }
  });

  it('is blocked by Show Lock for tokens but not for the UI', async () => {
    const h = await harness();
    const par = rgbwPar();
    await h.ok('profile.add', par);
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    await h.ok('show.lock');
    const body = { profileId: par.id, modeId: par.modes[0]?.id };
    expect((await h.run('fixture.add', body, { token: token.secret })).status).toBe(423);
    expect((await h.run('fixture.add', body)).status).toBe(200);
  });
});

describe('read endpoints', () => {
  it('lists profiles and fixtures sorted by number, filters by universe, and needs a show', async () => {
    const h = await harness({ openShow: false });
    for (const path of [
      '/profiles',
      '/fixtures',
      '/patch',
      '/patch/next-free?universe=1&footprint=4',
    ]) {
      expect((await h.get(path)).status, path).toBe(409);
    }
    await h.ok('show.open', { showId: h.show.id });
    const par = rgbwPar();
    const a = await addFixtures(h, par, {
      count: 2,
      startNumber: 20,
      universe: 2,
      startAddress: 1,
    });
    await h.ok('fixture.add', { profileId: par.id, modeId: par.modes[0]?.id, startNumber: 5 });

    expect((await h.get<FixtureProfile[]>('/profiles')).body.map((p) => p.id)).toEqual([par.id]);
    expect((await h.get<FixtureProfile>(`/profiles/${par.id}`)).body.id).toBe(par.id);
    expect((await h.get(`/profiles/${newId()}`)).status).toBe(404);
    expect((await h.fixtures()).map((f) => f.number)).toEqual([5, 20, 21]);
    expect((await h.get<Fixture[]>('/fixtures?universe=2')).body.map((f) => f.number)).toEqual([
      20, 21,
    ]);
    expect((await h.get<Fixture[]>('/fixtures?universe=9')).body).toEqual([]);
    expect((await h.get<Fixture>(`/fixtures/${a[0]?.id}`)).body.number).toBe(20);
    expect((await h.get(`/fixtures/${newId()}`)).status).toBe(404);
    // Operators (show.view) can read.
    expect((await h.get('/fixtures', h.operator.cookie)).status).toBe(200);
  });

  it('builds the patch map with footprints, free ranges and conflicts', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [a, b] = await addFixtures(h, par, { count: 2, universe: 1, startAddress: 1 });
    const [c] = (
      await h.ok<FixturesOut>('fixture.add', {
        profileId: par.id,
        modeId: par.modes[1]?.id,
        universe: 1,
        startAddress: 3,
        allowOverlap: true,
      })
    ).fixtures;
    await h.ok('fixture.add', { profileId: par.id, modeId: par.modes[0]?.id });
    const map = (
      await h.get<{
        universes: {
          universe: number;
          fixtures: { number: number; address: number; footprint: number; endAddress: number }[];
          free: { from: number; to: number }[];
          hasOutput: boolean;
        }[];
        unpatched: { number: number }[];
        conflicts: { universe: number; from: number; to: number }[];
      }>('/patch')
    ).body;
    expect(map.universes).toHaveLength(1);
    expect(map.universes[0]?.fixtures.map((f) => [f.number, f.address, f.endAddress])).toEqual([
      [a?.number, 1, 4],
      [c?.number, 3, 10],
      [b?.number, 5, 8],
    ]);
    expect(map.universes[0]?.free).toEqual([{ from: 11, to: 512 }]);
    expect(map.universes[0]?.hasOutput).toBe(true);
    expect(map.unpatched).toHaveLength(1);
    expect(map.conflicts.map((x) => [x.from, x.to])).toEqual([
      [3, 4],
      [5, 8],
    ]);
  });

  it('finds the next free range, suggesting a later universe when full', async () => {
    const h = await harness();
    const head = movingHead();
    await addFixtures(h, head, { count: 2, universe: 1, startAddress: 1 });
    const q = async (query: string) =>
      (
        await h.get<{
          address: number | null;
          suggestion: { universe: number; address: number } | null;
          reason?: string;
          length: number;
        }>(`/patch/next-free?${query}`)
      ).body;
    expect(await q('universe=1&footprint=4&count=1')).toMatchObject({ address: 33, length: 4 });
    expect(await q('universe=2&footprint=16&count=3')).toMatchObject({ address: 1, length: 48 });
    // Two heads use 1-32; 30 more (480 channels) fit exactly, 31 do not.
    expect(await q('universe=1&footprint=16&count=30')).toMatchObject({ address: 33 });
    expect(await q('universe=1&footprint=16&count=31')).toMatchObject({
      address: null,
      suggestion: { universe: 2, address: 1 },
    });
    expect(await q('universe=1&footprint=16&count=33')).toMatchObject({
      address: null,
      suggestion: null,
      reason: expect.stringContaining('do not fit') as unknown,
    });
    expect((await h.get('/patch/next-free?universe=1')).status).toBe(400);
    expect((await h.get('/patch/next-free?universe=0&footprint=4')).status).toBe(400);
  });

  it('finds a gap between fixtures', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [a, b, c] = await addFixtures(h, par, { count: 3, universe: 1, startAddress: 1 });
    await h.ok('fixture.unpatch', { ids: [b?.id] });
    expect(a && c).toBeTruthy();
    const res = await h.get<{ address: number }>('/patch/next-free?universe=1&footprint=4&count=1');
    expect(res.body.address).toBe(5);
    const big = await h.get<{ address: number }>('/patch/next-free?universe=1&footprint=5&count=1');
    expect(big.body.address).toBe(13);
  });
});

describe('REST convenience mutations and OpenAPI', () => {
  it('adds, edits and deletes through the resource routes', async () => {
    const h = await harness();
    const par = rgbwPar();
    const cookie = h.admin.cookie;
    const added = await api<{ created: boolean }>(h.server, 'POST', v1('/profiles'), {
      cookie,
      body: par,
    });
    expect(added.status).toBe(201);
    const fix = await api<FixturesOut>(h.server, 'POST', v1('/fixtures'), {
      cookie,
      body: { profileId: par.id, modeId: par.modes[0]?.id, count: 2 },
    });
    expect(fix.status).toBe(201);
    const id = fix.body.fixtures[0]?.id;
    const patched = await api<{ fixture: Fixture }>(h.server, 'PATCH', v1(`/fixtures/${id}`), {
      cookie,
      body: { name: 'Renamed' },
    });
    expect(patched.body.fixture.name).toBe('Renamed');
    expect(
      (await api(h.server, 'PATCH', v1(`/profiles/${par.id}`), { cookie, body: { model: 'M' } }))
        .status,
    ).toBe(200);
    expect((await api(h.server, 'DELETE', v1(`/fixtures/${id}`), { cookie })).status).toBe(200);
    expect((await api(h.server, 'DELETE', v1(`/profiles/${par.id}`), { cookie })).status).toBe(409);
    // Operators are refused.
    expect(
      (await api(h.server, 'POST', v1('/fixtures'), { cookie: h.operator.cookie, body: {} }))
        .status,
    ).toBe(400);
    expect(
      (
        await api(h.server, 'POST', v1('/fixtures'), {
          cookie: h.operator.cookie,
          body: { profileId: par.id, modeId: par.modes[0]?.id },
        })
      ).status,
    ).toBe(403);
  });

  it('documents every new route and command', async () => {
    const h = await harness();
    const doc = (
      await api<{ paths: Record<string, Record<string, unknown>> }>(
        h.server,
        'GET',
        v1('/openapi.json'),
      )
    ).body;
    const paths = Object.keys(doc.paths);
    for (const p of [
      '/profiles',
      '/profiles/{id}',
      '/fixtures',
      '/fixtures/{id}',
      '/patch',
      '/patch/next-free',
      '/history',
      '/commands/fixture.add',
      '/commands/fixture.move',
      '/commands/profile.add',
      '/commands/undo',
      '/commands/redo',
    ]) {
      expect(paths, p).toContain(p);
    }
    expect(doc.paths['/commands/fixture.move']?.['post']).toMatchObject({
      'x-beacon-permission': 'patch.edit',
      'x-beacon-undoable': true,
    });
  });
});

describe('storage', () => {
  it('has a unique index on fixture numbers and migrates v1 venues in place', () => {
    const dir = makeTempDir();
    const path = join(dir, 'venue.sqlite');
    const options = { kind: 'venue' as const, backupDir: join(dir, 'backups') };
    const old = openDatabase(path, { ...options, migrations: VENUE_MIGRATIONS.slice(0, 1) });
    const doc = (n: number, universe: number | null) =>
      JSON.stringify(
        fixtureSchema.parse({
          id: newId(),
          number: n,
          name: `F${n}`,
          profileId: newId(),
          modeId: newId(),
          patch: universe ? { universe, address: 1 } : null,
        }),
      );
    old.db.prepare('INSERT INTO fixtures (id, data) VALUES (?, ?)').run('a', doc(1, 4));
    old.db.close();

    const { db, migration } = openDatabase(path, { ...options, migrations: VENUE_MIGRATIONS });
    expect(migration.from).toBe(1);
    expect(migration.backupPath).toBeDefined();
    const row = db.prepare('SELECT number, universe FROM fixtures').get();
    expect(row).toEqual({ number: 1, universe: 4 });
    expect(() =>
      db.prepare('INSERT INTO fixtures (id, data) VALUES (?, ?)').run('b', doc(1, null)),
    ).toThrow(/UNIQUE/);
    db.prepare('INSERT INTO fixtures (id, data) VALUES (?, ?)').run('c', doc(2, null));
    expect(db.prepare('SELECT COUNT(*) AS n FROM fixtures').get()).toEqual({ n: 2 });
    db.close();
    const check = new Database(path, { readonly: true });
    expect(check.pragma('user_version', { simple: true })).toBe(VENUE_MIGRATIONS.length);
    check.close();
  });
});
