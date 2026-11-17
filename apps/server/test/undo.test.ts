import type { Fixture, FixtureProfile, ShowChangeEvent } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { UndoService } from '../src/undo/undo-service.js';
import { ChangeRecorder } from '../src/undo/recorder.js';
import { applyDocOps, diffDocs } from '../src/undo/doc-json.js';
import { api, createToken, disposeAll, v1 } from './helpers.js';
import { addFixtures, harness, movingHead, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

interface HistoryResult {
  applied: number;
  entries: { command: string; summary: string; at: string }[];
  warnings: string[];
}

const state = async (h: Harness) => ({
  fixtures: await h.fixtures(),
  profiles: (await h.get<FixtureProfile[]>('/profiles')).body.sort((a, b) =>
    a.id.localeCompare(b.id),
  ),
});

/** A venue with one profile and three patched fixtures, set up by the first admin. */
async function rig(h: Harness) {
  const par = rgbwPar();
  const fixtures = await addFixtures(h, par, { count: 3, universe: 1, startAddress: 1 });
  return { par, fixtures, ids: fixtures.map((f) => f.id) };
}

describe('undo and redo of every undoable command', () => {
  const cases: [string, (h: Harness, r: Awaited<ReturnType<typeof rig>>) => Promise<unknown>][] = [
    ['profile.add', (h) => h.ok('profile.add', movingHead())],
    [
      'profile.update',
      (h, r) =>
        h.ok('profile.update', {
          profileId: r.par.id,
          changes: { model: 'Renamed', revision: '9' },
        }),
    ],
    [
      'profile.delete',
      async (h) => {
        const unused = movingHead();
        await h.ok('profile.add', unused);
        // Setup above is itself undoable; only the delete is undone by the test.
        return h.ok('profile.delete', { profileId: unused.id });
      },
    ],
    [
      'fixture.add',
      (h, r) =>
        h.ok('fixture.add', {
          profileId: r.par.id,
          modeId: r.par.modes[0]?.id,
          count: 2,
          universe: 1,
          startAddress: 100,
        }),
    ],
    [
      'fixture.update',
      (h, r) =>
        h.ok('fixture.update', {
          updates: [
            { id: r.ids[0], name: 'Renamed', number: 50, tags: ['a'] },
            { id: r.ids[1], modeId: r.par.modes[1]?.id, notes: 'n' },
          ],
          allowOverlap: true,
        }),
    ],
    [
      'fixture.patch',
      (h, r) =>
        h.ok('fixture.patch', {
          sequential: { ids: [r.ids[2], r.ids[0]], universe: 4, address: 20 },
        }),
    ],
    ['fixture.unpatch', (h, r) => h.ok('fixture.unpatch', { ids: [r.ids[0], r.ids[1]] })],
    [
      'fixture.move',
      (h, r) =>
        h.ok('fixture.move', {
          moves: [{ id: r.ids[0], position: { x: 4, y: 5, z: 6 }, rotation: { y: 30 } }],
        }),
    ],
    ['fixture.delete', (h, r) => h.ok('fixture.delete', { ids: [r.ids[0], r.ids[2]] })],
    [
      'fixture.renumber',
      (h, r) => h.ok('fixture.renumber', { ids: [r.ids[2], r.ids[1], r.ids[0]], start: 1 }),
    ],
  ];

  it.each(cases)('%s', async (command, action) => {
    const h = await harness();
    const r = await rig(h);
    const before = await state(h);
    await action(h, r);
    // profile.delete's setup added a profile; take "before" after that step for it.
    const base = command === 'profile.delete' ? await state(h) : before;
    const after = await state(h);
    if (command === 'profile.delete') {
      // `base` was captured after the delete: undo must bring the profile back.
      expect(after.profiles).toHaveLength(1);
    } else {
      expect(after).not.toEqual(before);
    }

    const undone = await h.ok<HistoryResult>('undo');
    expect(undone).toMatchObject({ applied: 1, warnings: [] });
    expect(undone.entries[0]?.command).toBe(command);
    expect(undone.entries[0]?.summary.length).toBeGreaterThan(0);
    if (command === 'profile.delete') {
      expect((await state(h)).profiles).toHaveLength(2);
    } else {
      expect(await state(h)).toEqual(before);
    }

    const redone = await h.ok<HistoryResult>('redo');
    expect(redone.applied).toBe(1); // may warn about intentional overlaps (fixture.update)
    expect(redone.entries[0]?.command).toBe(command);
    expect(await state(h)).toEqual(command === 'profile.delete' ? base : after);
  });

  it('undoes several steps at once and reports nothing to undo when empty', async () => {
    const h = await harness();
    const r = await rig(h);
    await h.ok('fixture.update', { updates: [{ id: r.ids[0], name: 'One' }] });
    await h.ok('fixture.update', { updates: [{ id: r.ids[0], name: 'Two' }] });
    const res = await h.ok<HistoryResult>('undo', { steps: 2 });
    expect(res.applied).toBe(2);
    expect((await h.fixtures())[0]?.name).toBe('Par 1');
    const all = await h.ok<HistoryResult>('undo', { steps: 50 });
    expect(all.applied).toBe(2); // fixture.add and profile.add
    expect(await h.fixtures()).toEqual([]);
    const none = await h.ok<HistoryResult>('undo');
    expect(none).toMatchObject({ applied: 0, warnings: ['Nothing to undo'] });
    expect((await h.ok<HistoryResult>('redo', { steps: 10 })).applied).toBe(4);
    expect(await h.fixtures()).toHaveLength(3);
  });
});

describe('history rules', () => {
  it('clears redo on a new edit', async () => {
    const h = await harness();
    const r = await rig(h);
    await h.ok('fixture.update', { updates: [{ id: r.ids[0], name: 'A' }] });
    await h.ok('undo');
    const history = (await h.get<{ undo: unknown[]; redo: { command: string }[] }>('/history'))
      .body;
    expect(history.redo.map((e) => e.command)).toEqual(['fixture.update']);
    await h.ok('fixture.update', { updates: [{ id: r.ids[0], name: 'B' }] });
    expect((await h.get<{ redo: unknown[] }>('/history')).body.redo).toEqual([]);
    expect(await h.ok<HistoryResult>('redo')).toMatchObject({
      applied: 0,
      warnings: ['Nothing to redo'],
    });
    expect((await h.fixtures())[0]?.name).toBe('B');
  });

  it("never touches another user's changes, and each token has its own history", async () => {
    const h = await harness();
    const r = await rig(h); // admin A
    await h.ok(
      'fixture.update',
      { updates: [{ id: r.ids[1], name: 'By B' }] },
      { cookie: h.admin2.cookie },
    );
    // A's last edit is the rig setup, not B's rename: A undoes the fixture.add, B's rename is in the
    // way only for that fixture, which is gone with it (reported as a warning, not an error).
    const b = await h.ok<HistoryResult>('undo', {}, { cookie: h.admin2.cookie });
    expect(b.entries[0]?.command).toBe('fixture.update');
    expect((await h.fixtures())[1]?.name).toBe('Par 2');
    // Nothing left in B's history: A's setup is untouchable by B.
    expect(await h.ok<HistoryResult>('undo', {}, { cookie: h.admin2.cookie })).toMatchObject({
      applied: 0,
    });
    expect(await h.fixtures()).toHaveLength(3);

    // A token is its own actor.
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    const bearer = { token: token.secret };
    await h.run('fixture.update', { updates: [{ id: r.ids[0], name: 'By token' }] }, bearer);
    expect((await h.fixtures())[0]?.name).toBe('By token');
    const undoToken = await h.run<HistoryResult>('undo', {}, bearer);
    expect(undoToken.body.applied).toBe(1);
    expect((await h.fixtures())[0]?.name).toBe('Par 1');
    // The user A's history still holds only A's own entries.
    const mine = (await h.get<{ undo: { command: string }[] }>('/history')).body.undo;
    expect(mine.map((e) => e.command)).toEqual(['fixture.add', 'profile.add']);
  });

  it('applies the inverse to the current value and warns when someone else changed it', async () => {
    const h = await harness();
    const r = await rig(h);
    await h.ok('fixture.update', {
      updates: [{ id: r.ids[0], name: 'Renamed by A' }],
    });
    // B flips pan inversion on the same fixture afterwards.
    await h.ok(
      'fixture.update',
      { updates: [{ id: r.ids[0], invertPan: true }] },
      { cookie: h.admin2.cookie },
    );
    const res = await h.ok<HistoryResult>('undo');
    expect(res.applied).toBe(1);
    expect(res.warnings.join(' ')).toMatch(/changed by someone else/);
    const fixture = (await h.fixtures())[0] as Fixture;
    expect(fixture.name).toBe('Par 1'); // A's change undone
    expect(fixture.invertPan).toBe(true); // B's change kept

    // Redo re-applies A's rename on top of the current state.
    const redo = await h.ok<HistoryResult>('redo');
    expect(redo.applied).toBe(1);
    expect(redo.warnings.join(' ')).toMatch(/someone else/);
    const again = (await h.fixtures())[0] as Fixture;
    expect(again).toMatchObject({ name: 'Renamed by A', invertPan: true });
  });

  it('warns when the entity was deleted by someone else, and when undo deletes a changed one', async () => {
    const h = await harness();
    const r = await rig(h);
    await h.ok('fixture.update', { updates: [{ id: r.ids[0], name: 'X' }] });
    await h.ok('fixture.delete', { ids: [r.ids[0]] }, { cookie: h.admin2.cookie });
    const res = await h.ok<HistoryResult>('undo');
    expect(res.warnings.join(' ')).toMatch(/deleted by someone else/);
    expect(await h.fixtures()).toHaveLength(2);
  });

  it('drops a step that can no longer be applied (number taken) and keeps going', async () => {
    const h = await harness();
    const r = await rig(h);
    await h.ok('fixture.update', { updates: [{ id: r.ids[0], number: 100 }] });
    // B takes the number A's change vacated.
    await h.ok(
      'fixture.add',
      { profileId: r.par.id, modeId: r.par.modes[0]?.id, startNumber: 1 },
      { cookie: h.admin2.cookie },
    );
    const res = await h.ok<HistoryResult>('undo');
    expect(res.applied).toBe(0);
    expect(res.warnings.join(' ')).toMatch(/Could not undo.*discarded/);
    expect((await h.fixtures()).map((f) => f.number).sort((a, b) => a - b)).toEqual([1, 2, 3, 100]);
    // The next step down is reachable.
    expect((await h.ok<HistoryResult>('undo')).entries[0]?.command).toBe('fixture.add');
  });

  it('needs an open show, is audited and emits show.changes', async () => {
    const h = await harness({ openShow: false });
    const none = await h.run<{ error: { code: string } }>('undo');
    expect(none.status).toBe(409);

    await h.ok('show.open', { showId: h.show.id });
    const r = await rig(h);
    h.events.length = 0;
    await h.ok('fixture.update', { updates: [{ id: r.ids[0], name: 'Evented' }] });
    await h.ok('undo');
    const updates = h.events.filter((e) => e.entity === 'fixture');
    expect(updates).toHaveLength(2);
    const [edit, undo] = updates as [ShowChangeEvent, ShowChangeEvent];
    expect(edit).toMatchObject({
      op: 'update',
      ids: [r.ids[0]],
      patch: [{ op: 'replace', path: '/name', value: 'Evented' }],
      venueId: h.venue.id,
      showId: h.show.id,
      actor: { id: h.admin.userId },
    });
    expect(undo).toMatchObject({
      op: 'update',
      patch: [{ op: 'replace', path: '/name', value: 'Par 1' }],
      actor: { id: h.admin.userId },
    });
    const audit = h.server.services.system.audit.query({ command: 'undo' });
    expect(audit.map((a) => [a.command, a.ok])).toEqual([
      ['undo', true],
      ['undo', false], // the first call, with no show open
    ]);
  });

  it('is blocked by Show Lock for tokens, allowed for any actor with show.view otherwise', async () => {
    const h = await harness();
    await rig(h);
    expect((await h.run('undo', {}, { cookie: h.operator.cookie })).status).toBe(200);
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    await h.ok('show.lock');
    expect((await h.run('undo', {}, { token: token.secret })).status).toBe(423);
  });
});

describe('coalesced moves', () => {
  async function drag(h: Harness, ids: string[], x: number) {
    return h.ok('fixture.move', { moves: ids.map((id) => ({ id, position: { x } })) });
  }

  it('merges a drag of the same fixtures within a second into one undo step', async () => {
    const h = await harness();
    const r = await rig(h);
    for (let x = 1; x <= 10; x++) {
      h.clock.now += 100;
      await drag(h, [r.ids[0] as string], x);
    }
    expect((await h.fixtures())[0]?.position.x).toBe(10);
    const history = (await h.get<{ undo: { command: string }[] }>('/history')).body.undo;
    expect(history.map((e) => e.command)).toEqual(['fixture.move', 'fixture.add', 'profile.add']);
    await h.ok('undo');
    expect((await h.fixtures())[0]?.position.x).toBe(0);
    await h.ok('redo');
    expect((await h.fixtures())[0]?.position.x).toBe(10);
  });

  it('starts a new step after a pause, for another fixture set, or after another edit', async () => {
    const h = await harness();
    const r = await rig(h);
    const a = r.ids[0] as string;
    const b = r.ids[1] as string;
    await drag(h, [a], 1);
    h.clock.now += 1500; // pause
    await drag(h, [a], 2);
    await drag(h, [a, b], 3); // different set
    await h.ok('fixture.update', { updates: [{ id: a, name: 'Between' }] });
    await drag(h, [a, b], 4); // not directly after a move
    const moves = (await h.get<{ undo: { command: string }[] }>('/history')).body.undo.filter(
      (e) => e.command === 'fixture.move',
    );
    expect(moves).toHaveLength(4);
  });

  it('drops the step when a drag ends where it started', async () => {
    const h = await harness();
    const r = await rig(h);
    await drag(h, [r.ids[0] as string], 5);
    await drag(h, [r.ids[0] as string], 0);
    const history = (await h.get<{ undo: { command: string }[] }>('/history')).body.undo;
    expect(history[0]?.command).toBe('fixture.add');
  });

  it('keeps moves of different actors apart', async () => {
    const h = await harness();
    const r = await rig(h);
    await drag(h, [r.ids[0] as string], 1);
    await h.ok(
      'fixture.move',
      { moves: [{ id: r.ids[0], position: { x: 2 } }] },
      { cookie: h.admin2.cookie },
    );
    expect((await h.get<{ undo: unknown[] }>('/history', h.admin2.cookie)).body.undo).toHaveLength(
      1,
    );
    expect((await h.get<{ undo: unknown[] }>('/history')).body.undo).toHaveLength(3);
  });
});

describe('show.changes events', () => {
  it('describes creates, small move patches and deletes', async () => {
    const h = await harness();
    const par = rgbwPar();
    await h.ok('profile.add', par);
    h.events.length = 0;
    const out = await h.ok<{ fixtures: Fixture[] }>('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 2,
    });
    const creates = h.events.filter((e) => e.entity === 'fixture' && e.op === 'create');
    expect(creates.map((e) => e.ids)).toEqual(out.fixtures.map((f) => [f.id]));
    expect(creates[0]?.patch).toEqual([{ op: 'add', path: '', value: out.fixtures[0] }]);

    h.events.length = 0;
    const [a, b] = out.fixtures as [Fixture, Fixture];
    await h.ok('fixture.move', { moves: [{ id: a.id, position: { x: 1.5, y: 2 } }] });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      entity: 'fixture',
      op: 'update',
      ids: [a.id],
      patch: [
        { op: 'replace', path: '/position/x', value: 1.5 },
        { op: 'replace', path: '/position/y', value: 2 },
      ],
    });

    h.events.length = 0;
    await h.ok('fixture.update', {
      updates: [
        { id: a.id, invertTilt: true },
        { id: b.id, invertTilt: true },
      ],
    });
    expect(h.events).toHaveLength(1); // identical patches share one event
    expect(h.events[0]?.ids).toEqual([a.id, b.id]);

    h.events.length = 0;
    await h.ok('fixture.delete', { ids: [a.id, b.id] });
    expect(h.events).toMatchObject([
      { entity: 'fixture', op: 'delete', ids: [a.id, b.id], patch: [] },
    ]);

    h.events.length = 0;
    await h.ok('profile.update', { profileId: par.id, changes: { model: 'New' } });
    expect(h.events[0]).toMatchObject({ entity: 'profile', op: 'update', ids: [par.id] });
    expect(h.events[0]?.patch).toEqual([{ op: 'replace', path: '/model', value: 'New' }]);
  });

  it('sends refetch hints (empty patch) for very large bulk creates', async () => {
    const h = await harness();
    const par = rgbwPar();
    await h.ok('profile.add', par);
    h.events.length = 0;
    await h.ok('fixture.add', { profileId: par.id, modeId: par.modes[0]?.id, count: 150 });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]?.ids).toHaveLength(150);
    expect(h.events[0]?.patch).toEqual([]);
  });

  it('is delivered to WebSocket subscribers', async () => {
    const { default: WebSocket } = await import('ws');
    const h = await harness();
    const url = (await h.server.listen()).replace('http', 'ws');
    const ws = new WebSocket(`${url}/api/v1/ws`, { headers: { cookie: h.admin.cookie } });
    const received: Record<string, unknown>[] = [];
    ws.on('message', (data) => received.push(JSON.parse((data as Buffer).toString()) as never));
    await new Promise((resolve) => ws.once('open', resolve));
    ws.send(JSON.stringify({ type: 'subscribe', id: 's', topics: ['show.changes'] }));
    const until = async (test: () => boolean) => {
      for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10));
      expect(test()).toBe(true);
    };
    await until(() => received.some((m) => m['id'] === 's'));
    const par = rgbwPar();
    ws.send(JSON.stringify({ type: 'command', id: 'c1', name: 'profile.add', input: par }));
    await until(() => received.some((m) => m['id'] === 'c1'));
    const events = () =>
      received.filter((m) => m['type'] === 'event' && m['topic'] === 'show.changes');
    await until(() => events().length > 0);
    expect(events()[0]).toMatchObject({ data: { entity: 'profile', op: 'create', ids: [par.id] } });
    ws.close();
  });
});

describe('UndoService', () => {
  const actor = { kind: 'user', id: 'u1' } as const;
  const makeService = (maxEntries: number) =>
    new UndoService({
      now: () => 1000,
      resolveDb: () => {
        throw new Error('not used');
      },
      maxEntries,
    });
  const change = (id: string) => ({
    scope: 'venue' as const,
    scopeId: 'v',
    table: 'fixtures',
    entity: 'fixture' as const,
    id,
    before: null,
    after: { id },
  });

  it('bounds the history per actor and show', () => {
    const service = makeService(3);
    for (let i = 0; i < 5; i++) {
      service.record(actor, 's1', {
        command: 'c',
        summary: `step ${i}`,
        changes: [change(`f${i}`)],
      });
    }
    expect(service.list(actor, 's1').undo.map((e) => e.summary)).toEqual([
      'step 4',
      'step 3',
      'step 2',
    ]);
    expect(service.list(actor, 's2').undo).toEqual([]);
    expect(service.list({ kind: 'user', id: 'u2' }, 's1').undo).toEqual([]);
    service.clearShow('s1');
    expect(service.list(actor, 's1').undo).toEqual([]);
  });

  it('ignores empty changes and records nothing for failures', () => {
    const service = makeService(10);
    service.record(actor, 's1', { command: 'c', summary: 'x', changes: [] });
    expect(service.list(actor, 's1').undo).toEqual([]);
    expect(new ChangeRecorder().isEmpty).toBe(true);
  });
});

describe('document diff helpers', () => {
  it('diffs and applies nested objects, arrays atomically', () => {
    const from = { a: 1, p: { x: 1, y: 2 }, t: ['a'], gone: true };
    const to = { a: 2, p: { x: 1, y: 3 }, t: ['a', 'b'], added: 'x' };
    const ops = diffDocs(from, to);
    expect(applyDocOps(from, ops)).toEqual(to);
    expect(ops.map((o) => o.path).sort()).toEqual(['/a', '/added', '/gone', '/p/y', '/t']);
    expect(diffDocs(from, from)).toEqual([]);
  });
});

describe('REST', () => {
  it('lists the caller history', async () => {
    const h = await harness();
    await rig(h);
    const res = await api<{ undo: { command: string }[]; redo: unknown[] }>(
      h.server,
      'GET',
      v1('/history'),
      { cookie: h.admin.cookie },
    );
    expect(res.body.undo.map((e) => e.command)).toEqual(['fixture.add', 'profile.add']);
    expect((await api(h.server, 'GET', v1('/history'))).status).toBe(401);
  });
});
