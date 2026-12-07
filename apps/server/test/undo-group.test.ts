import type { Fixture, RoomObject } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, disposeAll, v1 } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

/** Run a command as the first admin with an undo group header. */
async function grouped(h: Harness, name: string, body: unknown, group: string) {
  const res = await api(h.server, 'POST', v1(`/commands/${name}`), {
    cookie: h.admin.cookie,
    body,
    headers: { 'x-beacon-undo-group': group },
  });
  expect(res.status).toBe(200);
}

describe('undo groups', () => {
  it('makes a drag that moves fixtures and room objects one undo step', async () => {
    const h = await harness();
    const [fixture] = await addFixtures(h, rgbwPar(), { count: 1 });
    const [stage] = (await h.get<RoomObject[]>('/room-objects')).body;
    const fixtureId = (fixture as Fixture).id;
    const stageId = (stage as RoomObject).id;

    await grouped(h, 'fixture.move', { moves: [{ id: fixtureId, position: { x: 2 } }] }, 'g-1');
    await grouped(h, 'room.move', { moves: [{ id: stageId, x: 2 }] }, 'g-1');

    const history = await h.get<{ undo: { summary: string }[] }>('/history');
    expect(history.body.undo[0]?.summary).toBe('Moved 1 fixture; Moved 1 room object');

    const undone = await h.ok<{ applied: number }>('undo', { steps: 1 });
    expect(undone.applied).toBe(1);
    const fixtures = await h.fixtures();
    expect(fixtures[0]?.position.x).toBe(0);
    const room = (await h.get<RoomObject[]>('/room-objects')).body;
    expect(room.find((o) => o.id === stageId)?.x).toBe(0);
  });

  it('keeps calls of different groups (or none) as separate steps', async () => {
    const h = await harness();
    const [fixture] = await addFixtures(h, rgbwPar(), { count: 1 });
    const [stage] = (await h.get<RoomObject[]>('/room-objects')).body;
    await grouped(
      h,
      'fixture.move',
      { moves: [{ id: (fixture as Fixture).id, position: { x: 2 } }] },
      'g-1',
    );
    await grouped(h, 'room.move', { moves: [{ id: (stage as RoomObject).id, x: 2 }] }, 'g-2');
    const history = await h.get<{ undo: { summary: string }[] }>('/history');
    expect(history.body.undo.slice(0, 2).map((e) => e.summary)).toEqual([
      'Moved 1 room object',
      'Moved 1 fixture',
    ]);
  });
});
