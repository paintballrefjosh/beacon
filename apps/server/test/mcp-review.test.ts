import type { CueRecord } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createToken, disposeAll } from './helpers.js';
import { callTool, cueByNumber, mcpClient, mcpRig, okTool } from './mcp-helpers.js';
import type { McpRig } from './mcp-helpers.js';

afterEach(disposeAll);

interface ReviewItem {
  cuelistId: string;
  cuelistNumber: number;
  cuelistName: string;
  cueId: string;
  cueNumber: string;
  cueName: string;
  review: {
    status: 'pending' | 'approved';
    by: { kind: string; id: string; displayName: string };
    at: string;
    previous: CueRecord | null;
  };
}

const reviews = async (rig: McpRig, cookie?: string): Promise<ReviewItem[]> =>
  (await rig.h.get<{ items: ReviewItem[] }>('/reviews', cookie)).body.items;

/** A human cue in cuelist "Sunday" and an AI client ready to edit it. */
async function setup() {
  const rig = await mcpRig();
  const list = await rig.h.ok<{ id: string; number: number }>('cuelist.create', { name: 'Sunday' });
  const humanCue = await rig.h.ok<CueRecord>('cue.create', {
    cuelistId: list.id,
    number: '1',
    name: 'Human cue',
    values: { [rig.front[0]?.id as string]: { Dimmer: { kind: 'raw', value: 0.4 } } },
  });
  const ai = await mcpClient(rig, { role: 'programmer' }, 'Claude');
  return { rig, list, humanCue, ai };
}

describe('review flow: marking', () => {
  it('marks cues recorded over MCP as pending, with who and when', async () => {
    const { rig, list, ai } = await setup();
    await okTool(ai, 'create_look', { targets: ['Front wash'], color: 'blue', intensity: 70 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5', name: 'Blue' });

    const cue = await cueByNumber(rig, list.id, '5');
    expect(cue?.review).toMatchObject({
      status: 'pending',
      previous: null,
      by: { kind: 'token', id: ai.tokenId, displayName: 'Claude' },
    });
    expect(Date.parse(cue?.review?.at as string)).not.toBeNaN();

    const items = await reviews(rig);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      cuelistId: list.id,
      cuelistNumber: list.number,
      cuelistName: 'Sunday',
      cueNumber: '5',
      cueName: 'Blue',
    });
    // Operators can look at the queue too (show.view).
    expect(await reviews(rig, rig.h.operator.cookie)).toHaveLength(1);
  });

  it('does not mark cues recorded by a person, nor when review is switched off', async () => {
    const { rig, list, ai } = await setup();
    expect(await reviews(rig)).toEqual([]);
    expect((await cueByNumber(rig, list.id, '1'))?.review).toBeUndefined();

    await rig.h.ok('settings.update', { 'mcp.requireReview': false });
    await okTool(ai, 'create_look', { targets: ['all'], intensity: 20 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '2' });
    expect((await cueByNumber(rig, list.id, '2'))?.review).toBeUndefined();
    expect(await reviews(rig)).toEqual([]);
  });

  it('marks edits of an existing human cue and keeps the original as previous', async () => {
    const { rig, list, humanCue, ai } = await setup();
    await okTool(ai, 'beacon_cue_update', { cueId: humanCue.id, name: 'AI rename' });
    const first = await cueByNumber(rig, list.id, '1');
    expect(first?.name).toBe('AI rename');
    expect(first?.review?.status).toBe('pending');
    expect(first?.review?.previous).toMatchObject({ id: humanCue.id, name: 'Human cue' });
    expect(first?.review?.previous).not.toHaveProperty('review');

    // A second AI edit keeps the very first state as the thing to return to.
    await okTool(ai, 'beacon_cue_update', { cueId: humanCue.id, name: 'AI rename 2' });
    const second = await cueByNumber(rig, list.id, '1');
    expect(second?.name).toBe('AI rename 2');
    expect(second?.review?.previous?.name).toBe('Human cue');

    // Recording over it with the programmer is an edit too.
    await okTool(ai, 'create_look', { targets: ['201'], intensity: 90 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '1' });
    const third = await cueByNumber(rig, list.id, '1');
    expect(third?.review?.previous?.name).toBe('Human cue');
    expect(third?.review?.previous?.values).toEqual(humanCue.values);
  });

  it('leaves a pending cue pending when a human edits it', async () => {
    const { rig, list, humanCue, ai } = await setup();
    await okTool(ai, 'beacon_cue_update', { cueId: humanCue.id, name: 'AI rename' });
    await rig.h.ok('cue.update', { cueId: humanCue.id, name: 'Human tweak' });
    const cue = await cueByNumber(rig, list.id, '1');
    expect(cue?.name).toBe('Human tweak');
    expect(cue?.review?.status).toBe('pending');
    expect(cue?.review?.previous?.name).toBe('Human cue');
    expect(cue?.review?.by.kind).toBe('token');
  });

  it('shows the pending state to the AI and plays pending cues normally', async () => {
    const { rig, list, ai } = await setup();
    await okTool(ai, 'create_look', { targets: ['Front wash'], color: 'blue', intensity: 70 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5', fadeInSec: 0 });
    const lists = await okTool<{ pendingReviewCount: number }>(ai, 'list_cuelists');
    expect(lists.data.pendingReviewCount).toBe(1);
    await rig.h.ok('cuelist.jump', { cuelistId: list.id, cueNumber: '5' });
    expect(rig.dmx(0)).toBe(178);
  });
});

describe('review flow: approve and reject', () => {
  it('approve removes the review and the cue stays as recorded', async () => {
    const { rig, list, ai } = await setup();
    await okTool(ai, 'create_look', { targets: ['Front wash'], color: 'blue', intensity: 70 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5' });
    const cue = (await cueByNumber(rig, list.id, '5')) as CueRecord;

    const out = await rig.h.ok<{ cueIds: string[] }>('cue.approve', {
      cuelistId: list.id,
      cueIds: [cue.id],
    });
    expect(out.cueIds).toEqual([cue.id]);
    const after = await cueByNumber(rig, list.id, '5');
    expect(after?.review).toBeUndefined();
    expect(after?.values).toEqual(cue.values);
    expect(await reviews(rig)).toEqual([]);
    const changes = rig.h.events.filter((e) => e.entity === 'cue');
    expect(changes.length).toBeGreaterThan(0);
  });

  it('reject restores the previous version, and deletes a cue that did not exist before', async () => {
    const { rig, list, humanCue, ai } = await setup();
    await okTool(ai, 'beacon_cue_update', { cueId: humanCue.id, name: 'AI rename' });
    await okTool(ai, 'create_look', { targets: ['Front wash'], color: 'blue', intensity: 70 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5' });
    const fresh = (await cueByNumber(rig, list.id, '5')) as CueRecord;
    expect(await reviews(rig)).toHaveLength(2);

    await rig.h.ok('cue.reject', { cuelistId: list.id, cueIds: [humanCue.id, fresh.id] });

    const restored = await cueByNumber(rig, list.id, '1');
    expect(restored?.name).toBe('Human cue');
    expect(restored?.review).toBeUndefined();
    expect(restored?.values).toEqual(humanCue.values);
    expect(await cueByNumber(rig, list.id, '5')).toBeUndefined();
    expect(await reviews(rig)).toEqual([]);
  });

  it('is undoable by the person who approved or rejected', async () => {
    const { rig, list, ai } = await setup();
    await okTool(ai, 'create_look', { targets: ['all'], intensity: 30 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5' });
    const cue = (await cueByNumber(rig, list.id, '5')) as CueRecord;
    await rig.h.ok('cue.reject', { cuelistId: list.id, cueIds: [cue.id] });
    expect(await cueByNumber(rig, list.id, '5')).toBeUndefined();
    await rig.h.ok('undo');
    expect((await cueByNumber(rig, list.id, '5'))?.review?.status).toBe('pending');
    await rig.h.ok('cue.approve', { cuelistId: list.id, cueIds: [cue.id] });
    await rig.h.ok('undo');
    expect((await cueByNumber(rig, list.id, '5'))?.review?.status).toBe('pending');
  });

  it('refuses unknown cues and cues that are not pending', async () => {
    const { rig, list, humanCue } = await setup();
    const unknown = await rig.h.run('cue.approve', {
      cuelistId: list.id,
      cueIds: ['01a1ec2e-9b93-74c4-a4e2-d5f683e26927'],
    });
    expect(unknown.status).toBe(404);
    const notPending = await rig.h.run('cue.approve', {
      cuelistId: list.id,
      cueIds: [humanCue.id],
    });
    expect(notPending.status).toBeGreaterThanOrEqual(400);
  });

  it('needs program.edit', async () => {
    const { rig, list, ai } = await setup();
    await okTool(ai, 'create_look', { targets: ['all'], intensity: 30 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5' });
    const cue = (await cueByNumber(rig, list.id, '5')) as CueRecord;
    const denied = await rig.h.run(
      'cue.approve',
      { cuelistId: list.id, cueIds: [cue.id] },
      { cookie: rig.h.operator.cookie },
    );
    expect(denied.status).toBe(403);
  });
});

describe('review flow: the AI cannot approve its own work', () => {
  it('does not offer approve or reject as tools', async () => {
    const { ai } = await setup();
    const names = (await ai.client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => /approve|reject|review/.test(n))).toEqual([]);
    await expect(
      callTool(ai, 'beacon_cue_approve', { cuelistId: 'x', cueIds: [] }),
    ).rejects.toThrow(/Unknown tool/);
  });

  it('refuses approve and reject over MCP even when called through the registry', async () => {
    const { rig, list, ai } = await setup();
    await okTool(ai, 'create_look', { targets: ['all'], intensity: 30 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5' });
    const cue = (await cueByNumber(rig, list.id, '5')) as CueRecord;
    const { createContext } = await import('../src/services.js');
    const { registry, services } = rig.h.server;
    const actor = {
      kind: 'token' as const,
      id: ai.tokenId,
      displayName: 'Claude',
      role: 'admin' as const,
      permissions: ['program.edit', 'show.view'],
      via: 'mcp' as const,
    };
    for (const name of ['cue.approve', 'cue.reject']) {
      await expect(
        registry.execute(
          name,
          { cuelistId: list.id, cueIds: [cue.id] },
          createContext(services, actor as never, 'r1'),
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect((await cueByNumber(rig, list.id, '5'))?.review?.status).toBe('pending');
  });

  it('only blocks approval by the MCP channel: a token acting through the REST API is a deliberate integration', async () => {
    const { rig, list, ai } = await setup();
    await okTool(ai, 'create_look', { targets: ['all'], intensity: 30 });
    await okTool(ai, 'record_cue', { cuelist: 'Sunday', cueNumber: '5' });
    const cue = (await cueByNumber(rig, list.id, '5')) as CueRecord;
    // A different token acting through the REST API (not MCP) is a deliberate integration.
    const other = await createToken(rig.h.server, rig.h.admin.cookie, { role: 'programmer' });
    const res = await rig.h.run(
      'cue.approve',
      { cuelistId: list.id, cueIds: [cue.id] },
      { token: other.secret },
    );
    expect(res.status).toBe(200);
  });
});
