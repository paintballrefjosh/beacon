import type { CueRecord, StatePreview } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeAll } from './helpers.js';
import { cueByNumber, mcpClient, mcpRig, okTool } from './mcp-helpers.js';

afterEach(disposeAll);

interface ReviewItem {
  cueNumber: string;
  review: { status: string };
}

/**
 * M5 exit (SPEC §16): "An AI client builds a look in blind and records it as a cue; the user
 * previews and approves."
 */
describe('M5 exit: an AI builds a look blind, a person previews and approves it', () => {
  it('goes from a described look to a played cue without the AI touching the output', async () => {
    const rig = await mcpRig();
    const { h } = rig;
    const list = await h.ok<{ id: string }>('cuelist.create', { name: 'Sunday' });

    // 1. An AI client with a Programmer-role token connects over MCP.
    const ai = await mcpClient(rig, { role: 'programmer' }, 'Claude');
    const silence = rig.universe();

    // 2. It builds a look on a group in blind: "front wash, blue, 70%".
    const look = await okTool<{ mode: string; lines: string[] }>(ai, 'create_look', {
      targets: ['Front wash'],
      color: 'blue',
      intensity: 70,
    });
    expect(look.data.mode).toBe('blind');
    expect(look.data.lines).toEqual(['Front wash (101–108): 70%, blue']);

    // 3. It records the look as cue 5.
    const rec = await okTool<{ cue: { id: string }; pendingReview: boolean }>(ai, 'record_cue', {
      cuelist: 'Sunday',
      cueNumber: '5',
      name: 'Blue wash',
      fadeInSec: 0,
    });
    expect(rec.data.pendingReview).toBe(true);

    // 4. Nothing reached the lights.
    expect(rig.universe()).toEqual(silence);

    // 5. The AI can read back what the cue does.
    const state = await okTool<{ lines: string[]; cue: { review: string } }>(ai, 'get_cue_state', {
      cuelist: 'Sunday',
      cue: '5',
    });
    expect(state.data.lines).toEqual(['Front wash (101–108): 70%, blue']);
    expect(state.data.cue.review).toBe('pending');

    // 6. A person sees it waiting for review, previews it without output, and approves it.
    const waiting = (await h.get<{ items: ReviewItem[] }>('/reviews')).body.items;
    expect(waiting.map((i) => [i.cueNumber, i.review.status])).toEqual([['5', 'pending']]);
    const cue = (await cueByNumber(rig, list.id, '5')) as CueRecord;
    expect(cue.id).toBe(rec.data.cue.id);
    expect(cue.review?.by.displayName).toBe('Claude');

    const preview = (await h.get<StatePreview>(`/cuelists/${list.id}/cues/${cue.id}/state`)).body;
    expect(preview.cueNumber).toBe('5');
    const front = preview.fixtures.find((f) => f.fixtureId === rig.front[0]?.id);
    expect(front?.intensity).toBeCloseTo(0.7, 2);
    expect(front?.color.b).toBeGreaterThan(front?.color.r ?? 1);
    expect(rig.universe()).toEqual(silence);

    await h.ok('cue.approve', { cuelistId: list.id, cueIds: [cue.id] });
    expect((await h.get<{ items: ReviewItem[] }>('/reviews')).body.items).toEqual([]);
    expect((await cueByNumber(rig, list.id, '5'))?.review).toBeUndefined();

    // 7. GO plays it, and the DMX is the look: 70% dimmer, blue on, red and green off.
    await h.ok('cuelist.go', { cuelistId: list.id });
    const first = rig.front[0];
    expect(first).toBeDefined();
    expect(rig.dmx(0)).toBe(178); // dimmer 70%
    expect(rig.dmx(1)).toBe(0); // red
    expect(rig.dmx(2)).toBe(0); // green
    expect(rig.dmx(3)).toBeGreaterThan(200); // blue
    // All eight pars of the group match, the back wash and the heads stay dark.
    for (let i = 0; i < 8; i++) expect(rig.dmx(i * 8)).toBe(178);
    for (let ch = 64; ch < 96; ch += 8) expect(rig.dmx(ch)).toBe(0);
  });

  it('shows the AI the result of its own work in words it can reason about', async () => {
    const rig = await mcpRig();
    const ai = await mcpClient(rig, { role: 'programmer' }, 'Claude');
    await okTool(ai, 'create_look', {
      targets: ['Front wash'],
      color: 'warm white',
      intensity: 60,
    });
    await okTool(ai, 'create_look', {
      targets: ['Back wash'],
      color: 'congo blue',
      intensity: 30,
      clearFirst: false,
    });
    const rec = await okTool<{ lines: string[] }>(ai, 'record_cue', {
      cuelist: 'Songs',
      createCuelist: true,
      name: 'Verse',
    });
    expect(rec.data.lines).toEqual([
      'Front wash (101–108): 60%, warm white',
      expect.stringMatching(/^Back wash \(201–204\): 30%, .*blue/),
    ]);
  });
});
