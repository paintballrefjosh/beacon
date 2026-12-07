import type { CueRecord, CuelistRecord } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { disposeAll } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const raw = (value: number) => ({ kind: 'raw' as const, value });
const colorOf = (r: number, g: number, b: number) => ({
  kind: 'color' as const,
  color: { r, g, b, whiteBoost: false },
});

/** A color as the RGBW pars store it: channel values (SPEC §4.5). */
const rgbw = (r: number, g: number, b: number, w = 0) => ({
  ColorAdd_R: raw(r),
  ColorAdd_G: raw(g),
  ColorAdd_B: raw(b),
  ColorAdd_W: raw(w),
});

/** An open show with three RGBW pars (Dimmer, R, G, B, W) at 1, 9 and 17 in universe 1. */
async function rig() {
  const h = await harness();
  const fixtures = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  const ids = fixtures.map((f): string => f.id);
  const engine = h.server.services.engine as unknown as FakeEngine;
  const dmx = (i: number, off = 0): number => engine.getUniverse(1)[i * 8 + off] as number;
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Worship' });
  return { h, ids, dmx, list };
}

const cueById = async (h: Harness, cuelistId: string, cueId: string): Promise<CueRecord> => {
  const cues = (await h.get<CueRecord[]>(`/cuelists/${cuelistId}/cues`)).body;
  const cue = cues.find((c) => c.id === cueId);
  if (!cue) throw new Error('cue missing');
  return cue;
};

describe('cue.setValues', () => {
  it('edits a cue that is not live without touching the output', async () => {
    const { h, ids, list, dmx } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(1) } },
    });
    const out = await h.ok<{ cue: CueRecord; applied: string[]; skipped: string[] }>(
      'cue.setValues',
      { cueId: cue.id, fixtureIds: [ids[0], ids[1]], set: { Color: colorOf(1, 0, 0) } },
    );
    expect(out.applied).toEqual([ids[0], ids[1]]);
    expect(out.cue.values[ids[0] as never]).toEqual({ Dimmer: raw(1), ...rgbw(1, 0, 0) });
    expect(out.cue.values[ids[1] as never]).toEqual(rgbw(1, 0, 0));
    expect((await cueById(h, list.id, cue.id)).values).toEqual(out.cue.values);
    await sleep(150);
    expect([dmx(0), dmx(0, 1), dmx(1, 1)]).toEqual([0, 0, 0]);
    // The cue is the one that goes out on GO.
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect([dmx(0), dmx(0, 1), dmx(1, 1)]).toEqual([255, 255, 255]);
  });

  it('a blocked cue keeps its whole look; a tracking cue stores only the change', async () => {
    const { h, ids, list } = await rig();
    const look = {
      [ids[0] as string]: { Dimmer: raw(1), ColorAdd_R: raw(1) },
      [ids[1] as string]: { Dimmer: raw(0.5) },
    };
    const blocked = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      mode: 'blocked',
      values: look,
    });
    const tracking = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      mode: 'tracking',
      values: { [ids[0] as string]: { Dimmer: raw(0.2) } },
    });
    const a = await h.ok<{ cue: CueRecord }>('cue.setValues', {
      cueId: blocked.id,
      fixtureIds: [ids[0]],
      set: { ColorAdd_G: raw(1) },
    });
    expect(a.cue.values).toEqual({
      [ids[0] as string]: { Dimmer: raw(1), ColorAdd_R: raw(1), ColorAdd_G: raw(1) },
      [ids[1] as string]: { Dimmer: raw(0.5) },
    });
    const b = await h.ok<{ cue: CueRecord }>('cue.setValues', {
      cueId: tracking.id,
      fixtureIds: [ids[2]],
      set: { Dimmer: raw(0.7) },
    });
    // Only what was recorded plus the change; nothing is copied in from cue 1.
    expect(b.cue.values).toEqual({
      [ids[0] as string]: { Dimmer: raw(0.2) },
      [ids[2] as string]: { Dimmer: raw(0.7) },
    });
  });

  it('a color replaces the color of the same fixture only, stored as channel values', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: {
        [ids[0] as string]: { Dimmer: raw(1), ColorAdd_R: raw(1), Color: colorOf(0, 1, 0) },
        [ids[1] as string]: { ColorAdd_R: raw(1) },
      },
    });
    const out = await h.ok<{ cue: CueRecord }>('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[0]],
      set: { Color: { kind: 'color', color: { r: 0.5, g: 0.5, b: 1, whiteBoost: true } } },
    });
    expect(out.cue.values[ids[0] as never]).toEqual({ Dimmer: raw(1), ...rgbw(0, 0, 0.5, 0.5) });
    expect(out.cue.values[ids[1] as never]).toEqual({ ColorAdd_R: raw(1) });
  });

  it('releases values from a cue: one attribute, all cells, a whole fixture', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: {
        [ids[0] as string]: { Dimmer: raw(1), ColorAdd_R: raw(1), Color: colorOf(1, 0, 0) },
        [ids[1] as string]: { Dimmer: raw(0.4) },
      },
    });
    const first = await h.ok<{ cue: CueRecord }>('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[0]],
      release: ['Color', 'ColorAdd_R'],
    });
    expect(first.cue.values[ids[0] as never]).toEqual({ Dimmer: raw(1) });
    const second = await h.ok<{ cue: CueRecord }>('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[1]],
      release: ['Dimmer'],
    });
    // An entry left with nothing is dropped.
    expect(Object.keys(second.cue.values)).toEqual([ids[0]]);
  });

  it('skips fixtures without the attribute and refuses when none has it', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', { cuelistId: list.id });
    const none = await h.run('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[0]],
      set: { Pan: raw(0.5) },
    });
    expect(none.status).toBe(409);
    const ok = await h.ok<{ applied: string[]; skipped: string[] }>('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[0]],
      set: { Pan: raw(0.5), Dimmer: raw(1) },
    });
    expect(ok.applied).toEqual([ids[0]]);
    expect((await cueById(h, list.id, cue.id)).values[ids[0] as never]).toEqual({
      Dimmer: raw(1),
    });
  });

  it('validates its input and the target', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', { cuelistId: list.id });
    expect((await h.run('cue.setValues', { cueId: cue.id, fixtureIds: [ids[0]] })).status).toBe(
      400,
    );
    expect(
      (await h.run('cue.setValues', { cueId: cue.id, fixtureIds: [], set: { Dimmer: raw(1) } }))
        .status,
    ).toBe(400);
    const missing = '01a1ec2e-9b93-74c4-a4e2-d5f683e26927';
    expect(
      (
        await h.run('cue.setValues', {
          cueId: missing,
          fixtureIds: [ids[0]],
          set: { Dimmer: raw(1) },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.run('cue.setValues', {
          cueId: cue.id,
          fixtureIds: [missing],
          set: { Dimmer: raw(1) },
        })
      ).status,
    ).toBe(404);
  });

  it('needs program.edit: an operator is refused and the cue is unchanged', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', { cuelistId: list.id });
    const res = await h.run(
      'cue.setValues',
      { cueId: cue.id, fixtureIds: [ids[0]], set: { Dimmer: raw(1) } },
      { cookie: h.operator.cookie },
    );
    expect(res.status).toBe(403);
    const programmer = await h.run(
      'cue.setValues',
      { cueId: cue.id, fixtureIds: [ids[0]], set: { Dimmer: raw(1) } },
      { cookie: h.programmer.cookie },
    );
    expect(programmer.status).toBe(200);
  });

  it('undo restores the cue and redo applies it again', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(0.3) } },
    });
    await h.ok('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[0]],
      set: { Dimmer: raw(1), Color: colorOf(1, 0, 0) },
    });
    const undone = await h.ok<{ applied: number }>('undo');
    expect(undone.applied).toBe(1);
    expect((await cueById(h, list.id, cue.id)).values).toEqual({
      [ids[0] as string]: { Dimmer: raw(0.3) },
    });
    await h.ok('redo');
    expect((await cueById(h, list.id, cue.id)).values[ids[0] as never]).toEqual({
      Dimmer: raw(1),
      ...rgbw(1, 0, 0),
    });
  });

  it('merges a fader drag into one undo step, but not edits of different attributes', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(0) } },
    });
    for (const level of [0.1, 0.2, 0.3, 0.4, 0.5]) {
      await h.ok('cue.setValues', {
        cueId: cue.id,
        fixtureIds: [ids[0]],
        set: { Dimmer: raw(level) },
      });
      h.clock.now += 30;
    }
    await h.ok('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[0]],
      set: { Color: colorOf(0, 1, 0) },
    });
    // Newest first: the color edit, then the whole drag.
    expect((await h.ok<{ applied: number }>('undo')).applied).toBe(1);
    expect((await cueById(h, list.id, cue.id)).values[ids[0] as never]).toEqual({
      Dimmer: raw(0.5),
    });
    expect((await h.ok<{ applied: number }>('undo')).applied).toBe(1);
    expect((await cueById(h, list.id, cue.id)).values[ids[0] as never]).toEqual({
      Dimmer: raw(0),
    });
  });

  it('a drag stops merging once the window has passed', async () => {
    const { h, ids, list } = await rig();
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(0) } },
    });
    await h.ok('cue.setValues', { cueId: cue.id, fixtureIds: [ids[0]], set: { Dimmer: raw(0.4) } });
    h.clock.now += 5000;
    await h.ok('cue.setValues', { cueId: cue.id, fixtureIds: [ids[0]], set: { Dimmer: raw(0.8) } });
    await h.ok('undo');
    expect((await cueById(h, list.id, cue.id)).values[ids[0] as never]).toEqual({
      Dimmer: raw(0.4),
    });
  });

  it('shows a change to the live cue at once, and leaves other cuelists alone', async () => {
    const { h, ids, list, dmx } = await rig();
    const other = await h.ok<CuelistRecord>('cuelist.create', { name: 'Other' });
    const otherCue = await h.ok<CueRecord>('cue.create', {
      cuelistId: other.id,
      values: { [ids[1] as string]: { Dimmer: raw(1) } },
    });
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(1), ColorAdd_R: raw(1) } },
    });
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect([dmx(0), dmx(0, 1), dmx(0, 2)]).toEqual([255, 255, 0]);
    // The cue is active: the edit reaches the output after the program recompiles.
    await h.ok('cue.setValues', {
      cueId: cue.id,
      fixtureIds: [ids[0]],
      set: { Color: colorOf(0, 1, 0) },
    });
    await sleep(200);
    expect(dmx(0, 1)).toBe(0);
    expect(dmx(0, 2)).toBe(255);
    // A cue of a cuelist that is not running stays dark.
    await h.ok('cue.setValues', {
      cueId: otherCue.id,
      fixtureIds: [ids[1]],
      set: { Dimmer: raw(0.5) },
    });
    await sleep(200);
    expect(dmx(1)).toBe(0);
  });
});
