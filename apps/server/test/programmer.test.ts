import type {
  CueRecord,
  CuelistRecord,
  Group,
  Preset,
  PlaybackState,
  ProgramDiagnostics,
  ProgrammerBuffer,
  StatePreview,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { createToken, disposeAll } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MISSING = '01a1ec2e-9b93-74c4-a4e2-d5f683e26927';
const raw = (value: number) => ({ kind: 'raw' as const, value });

/** An open show with three RGBW pars (Dimmer, R, G, B, W) at 1, 9 and 17 in universe 1. */
async function rig() {
  const h = await harness();
  const fixtures = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  const ids = fixtures.map((f): string => f.id);
  const engine = h.server.services.engine as unknown as FakeEngine;
  /** DMX value (0..255) of fixture `i`, channel offset `off`. */
  const dmx = (i: number, off = 0): number => engine.getUniverse(1)[i * 8 + off] as number;
  return { h, fixtures, ids, engine, dmx };
}

type Rig = Awaited<ReturnType<typeof rig>>;

async function newCuelist(h: Harness, name = 'Main') {
  return h.ok<CuelistRecord>('cuelist.create', { name });
}

const cuesOf = async (h: Harness, cuelistId: string) =>
  (await h.get<CueRecord[]>(`/cuelists/${cuelistId}/cues`)).body;

const buffer = async (h: Harness, cookie?: string) =>
  (await h.get<ProgrammerBuffer>('/programmer', cookie)).body;

async function select(h: Harness, fixtureIds: string[], cookie?: string) {
  return h.ok('selection.set', { fixtureIds }, cookie ? { cookie } : undefined);
}

describe('program service', () => {
  it('compiles the open show, exposes diagnostics and a monotonic version', async () => {
    const { h, ids } = await rig();
    const first = (await h.get<ProgramDiagnostics>('/program/diagnostics')).body;
    expect(first).toMatchObject({ showId: h.show.id, error: null });
    expect(first.slotCount).toBeGreaterThan(0);
    const list = await newCuelist(h);
    await h.ok('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(1) } },
    });
    const second = (await h.get<ProgramDiagnostics>('/program/diagnostics')).body;
    expect(second.version).toBeGreaterThan(first.version);
    expect(second.cuelistCount).toBe(first.cuelistCount + 1);
  });

  it('coalesces a burst of edits into few compiles', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    await sleep(120);
    const { program } = h.server.services;
    const before = program.compileCount;
    for (let i = 0; i < 8; i++) {
      await h.ok('cue.create', {
        cuelistId: list.id,
        values: { [ids[0] as string]: { Dimmer: raw(i / 10) } },
      });
    }
    await sleep(250);
    expect(program.compileCount - before).toBeLessThanOrEqual(4);
    expect((await h.get<ProgramDiagnostics>('/program/diagnostics')).body.cuelistCount).toBe(2);
  });

  it('loads an empty program when no show is open', async () => {
    const h = await harness({ openShow: false });
    const diagnostics = (await h.get<ProgramDiagnostics>('/program/diagnostics')).body;
    expect(diagnostics).toMatchObject({ showId: null, slotCount: 0 });
  });
});

describe('selection', () => {
  it('sets, adds, steps and clears the selection, expanding groups', async () => {
    const { h, ids } = await rig();
    const group = await h.ok<Group>('group.create', {
      name: 'Front',
      fixtureIds: [ids[1], ids[2]],
    });
    const set = await h.ok<{ selection: string[] }>('selection.set', { groupIds: [group.id] });
    expect(set.selection).toEqual([ids[1], ids[2]]);
    const added = await h.ok<{ selection: string[] }>('selection.add', {
      fixtureIds: [ids[0], ids[1]],
    });
    expect(added.selection).toEqual([ids[1], ids[2], ids[0]]);

    const a = await h.ok<{ selection: string[]; stepping: unknown }>('selection.next');
    expect(a).toMatchObject({ selection: [ids[1]], stepping: { index: 0, total: 3 } });
    expect((await h.ok<{ selection: string[] }>('selection.next')).selection).toEqual([ids[2]]);
    expect((await h.ok<{ selection: string[] }>('selection.prev')).selection).toEqual([ids[1]]);
    expect((await h.ok<{ selection: string[] }>('selection.prev')).selection).toEqual([ids[0]]);
    expect((await buffer(h)).stepping).toEqual({ index: 2, total: 3 });

    const cleared = await h.ok<{ selection: string[]; stepping: unknown }>('selection.clear');
    expect(cleared).toEqual({ selection: [], stepping: null });
  });

  it('rejects unknown fixtures and groups', async () => {
    const { h } = await rig();
    const res = await h.run('selection.set', { fixtureIds: [MISSING] });
    expect(res.status).toBe(404);
  });
});

describe('programmer (live)', () => {
  it('drives the output and reports its buffer', async () => {
    const { h, ids, dmx } = await rig();
    await select(h, [ids[0] as string, ids[1] as string]);
    const res = await h.ok<{ applied: number; mode: string }>('programmer.setIntensity', {
      level: 0.5,
    });
    expect(res).toMatchObject({ applied: 2, mode: 'live' });
    expect(dmx(0)).toBe(128);
    expect(dmx(1)).toBe(128);
    expect(dmx(2)).toBe(0);
    const buf = await buffer(h);
    expect(buf.mode).toBe('live');
    expect(buf.values[ids[0] as never]).toEqual({ Dimmer: raw(0.5) });

    await h.ok('programmer.setColor', { color: { r: 1, g: 0, b: 0 } });
    expect(dmx(0, 1)).toBe(255);
    expect(dmx(0, 2)).toBe(0);

    // Relative changes add to the current value.
    await h.ok('programmer.setAttribute', {
      attribute: 'Dimmer',
      value: { kind: 'relative', delta: 0.25 },
    });
    expect(dmx(0)).toBe(191);
  });

  it('skips fixtures without the attribute and needs a selection or fixtureIds', async () => {
    const { h, ids } = await rig();
    expect((await h.run('programmer.setIntensity', { level: 1 })).status).toBe(409);
    const res = await h.ok<{ applied: number; skipped: string[] }>('programmer.setAttribute', {
      fixtureIds: [ids[0]],
      attribute: 'Pan',
      value: raw(0.5),
    });
    expect(res).toMatchObject({ applied: 0, skipped: [ids[0]] });
  });

  it('keeps one buffer per actor and merges live buffers (last write wins)', async () => {
    const { h, ids, dmx } = await rig();
    const b = { cookie: h.admin2.cookie };
    await select(h, [ids[0] as string, ids[1] as string]);
    await h.ok('selection.set', { fixtureIds: [ids[1], ids[2]] }, b);
    await h.ok('programmer.setIntensity', { level: 0.2 });
    await h.ok('programmer.setIntensity', { level: 0.8 }, b);
    expect([dmx(0), dmx(1), dmx(2)]).toEqual([51, 204, 204]);
    expect((await buffer(h)).selection).toEqual([ids[0], ids[1]]);
    expect((await buffer(h, h.admin2.cookie)).selection).toEqual([ids[1], ids[2]]);

    // A newer write by the first actor wins on the shared fixture.
    await h.ok('programmer.setIntensity', { level: 0.4 });
    expect([dmx(0), dmx(1), dmx(2)]).toEqual([102, 102, 204]);

    // Clearing one actor leaves the other's values on stage.
    await h.ok('programmer.clear', {}, b);
    expect([dmx(0), dmx(1), dmx(2)]).toEqual([102, 102, 0]);
  });

  it('highlight is output only and never recorded', async () => {
    const { h, ids, dmx } = await rig();
    await select(h, [ids[1] as string]);
    await h.ok('programmer.highlight', { on: true });
    expect(dmx(1)).toBe(255);
    expect((await buffer(h)).values).toEqual({});
    await h.ok('programmer.highlight', { on: false });
    expect(dmx(1)).toBe(0);
  });

  it('applies a preset by reference', async () => {
    const { h, ids, dmx } = await rig();
    const red = (
      await h.ok<{ preset: Preset }>('preset.record', {
        category: 'Color',
        name: 'Red',
        values: { byFixture: { [ids[0] as string]: { ColorAdd_R: raw(1) } } },
      })
    ).preset;
    await select(h, [ids[0] as string, ids[1] as string]);
    const res = await h.ok<{ applied: number; skipped: string[] }>('programmer.applyPreset', {
      presetId: red.id,
    });
    expect(res).toMatchObject({ applied: 1, skipped: [ids[1]] });
    expect(dmx(0, 1)).toBe(255);
    expect((await buffer(h)).values[ids[0] as never]).toEqual({
      Preset_Color: { kind: 'preset', presetId: red.id },
    });
  });
});

describe('programmer (blind)', () => {
  it('stages values without touching the output and previews them', async () => {
    const { h, ids, dmx } = await rig();
    await h.ok('programmer.setMode', { mode: 'blind' });
    await select(h, [ids[0] as string]);
    const res = await h.ok<{ mode: string }>('programmer.setIntensity', { level: 1 });
    expect(res.mode).toBe('blind');
    expect(dmx(0)).toBe(0);
    const preview = (await h.get<StatePreview>('/preview/programmer')).body;
    expect(preview.fixtures.find((f) => f.fixtureId === ids[0])?.intensity).toBe(1);
    expect(dmx(0)).toBe(0);

    await h.ok('programmer.setMode', { mode: 'live' });
    expect(dmx(0)).toBe(255);
    await h.ok('programmer.setMode', { mode: 'blind' });
    expect(dmx(0)).toBe(0);
  });

  it('commits blind edits into a target cue', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(0.5) } },
    });
    await h.ok('programmer.setMode', { mode: 'blind' });
    await h.ok('programmer.setTarget', {
      target: { kind: 'cue', cuelistId: list.id, cueId: cue.id },
    });
    await select(h, [ids[1] as string]);
    await h.ok('programmer.setIntensity', { level: 0.7 });
    const preview = (await h.get<StatePreview>('/preview/programmer')).body;
    expect(preview.cueId).toBe(cue.id);
    expect(preview.look[ids[0] as never]?.['Dimmer']?.source).toEqual({ kind: 'recorded' });
    expect(preview.look[ids[1] as never]?.['Dimmer']?.source).toEqual({ kind: 'programmer' });

    const out = await h.ok<{ target: { kind: string; cue: CueRecord } }>(
      'programmer.commitBlind',
      {},
    );
    expect(out.target.kind).toBe('cue');
    const stored = (await cuesOf(h, list.id))[0] as CueRecord;
    expect(stored.values[ids[0] as never]).toEqual({ Dimmer: raw(0.5) });
    expect(stored.values[ids[1] as never]).toEqual({ Dimmer: raw(0.7) });
    expect((await buffer(h)).values).toEqual({});
  });

  it('requires program.edit', async () => {
    const { h } = await rig();
    const res = await h.run('programmer.setMode', { mode: 'blind' }, { cookie: h.operator.cookie });
    expect(res.status).toBe(403);
  });
});

describe('recording cues', () => {
  it('records a blocked cue, clears the programmer and undoes', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    const out = await h.ok<{ cue: CueRecord; created: boolean }>('cue.record', {
      cuelistId: list.id,
    });
    expect(out).toMatchObject({ created: true, cue: { number: '1', mode: 'blocked' } });
    expect(out.cue.values[ids[0] as never]).toEqual({ Dimmer: raw(1) });
    expect((await buffer(h)).values).toEqual({});
    expect((await buffer(h)).selection).toEqual([ids[0]]);

    await h.ok('undo');
    expect(await cuesOf(h, list.id)).toEqual([]);
  });

  it('keeps the programmer with clearProgrammer false and honours the setting', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    await h.ok('cue.record', { cuelistId: list.id, clearProgrammer: false });
    expect(Object.keys((await buffer(h)).values)).toEqual([ids[0]]);

    h.server.services.system.settings.set('programmer.clearAfterRecord', false);
    await h.ok('cue.record', { cuelistId: list.id });
    expect(Object.keys((await buffer(h)).values)).toEqual([ids[0]]);
    h.server.services.system.settings.set('programmer.clearAfterRecord', true);
    await h.ok('cue.record', { cuelistId: list.id });
    expect((await buffer(h)).values).toEqual({});
  });

  it('merge, replace and insert', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    const rec = (extra: Record<string, unknown> = {}) =>
      h.ok<{ cue: CueRecord; created: boolean }>('cue.record', { cuelistId: list.id, ...extra });

    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 0.3 });
    await rec({ cueNumber: '1' });
    await select(h, [ids[1] as string]);
    await h.ok('programmer.setIntensity', { level: 0.6 });
    const merged = await rec({ cueNumber: '1' });
    expect(merged.created).toBe(false);
    expect(Object.keys(merged.cue.values).sort()).toEqual([ids[0], ids[1]].sort());

    await h.ok('programmer.setIntensity', { level: 0.9 });
    const replaced = await rec({ cueNumber: '1', mode: 'replace' });
    expect(Object.keys(replaced.cue.values)).toEqual([ids[1]]);

    await h.ok('programmer.setIntensity', { level: 0.5 });
    await rec({ cueNumber: '2' });
    await h.ok('programmer.setIntensity', { level: 0.4 });
    const inserted = await h.ok<{ cue: CueRecord }>('cue.insert', {
      cuelistId: list.id,
      cueNumber: '1.5',
    });
    expect(inserted.cue.number).toBe('1.5');
    await h.ok('programmer.setIntensity', { level: 0.1 });
    const conflict = await h.run('cue.insert', { cuelistId: list.id, cueNumber: '2' });
    expect(conflict.status).toBe(409);
    expect((await cuesOf(h, list.id)).map((c) => c.number)).toEqual(['1', '1.5', '2']);
  });

  it('refuses to record an empty programmer', async () => {
    const { h } = await rig();
    const list = await newCuelist(h);
    expect((await h.run('cue.record', { cuelistId: list.id })).status).toBe(409);
  });

  it('records blocked cues as a snapshot of the active look and tracking cues as the programmer only', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    await h.ok('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(1) } },
    });
    await h.ok('cuelist.go', { cuelistId: list.id });

    await select(h, [ids[1] as string]);
    await h.ok('programmer.setIntensity', { level: 0.5 });
    const blocked = await h.ok<{ cue: CueRecord }>('cue.record', {
      cuelistId: list.id,
      clearProgrammer: false,
    });
    expect(Object.keys(blocked.cue.values).sort()).toEqual([ids[0], ids[1]].sort());

    const tracking = await h.ok<{ cue: CueRecord }>('cue.record', {
      cuelistId: list.id,
      recordMode: 'tracking',
    });
    expect(tracking.cue.mode).toBe('tracking');
    expect(Object.keys(tracking.cue.values)).toEqual([ids[1]]);
  });

  it('keeps preset references unless recordAs is values', async () => {
    const { h, ids } = await rig();
    const red = (
      await h.ok<{ preset: Preset }>('preset.record', {
        category: 'Color',
        values: { byFixture: { [ids[0] as string]: { ColorAdd_R: raw(1) } } },
      })
    ).preset;
    const list = await newCuelist(h);
    await select(h, [ids[0] as string]);
    await h.ok('programmer.applyPreset', { presetId: red.id });
    const ref = await h.ok<{ cue: CueRecord }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '1',
      clearProgrammer: false,
    });
    expect(ref.cue.values[ids[0] as never]).toEqual({
      Preset_Color: { kind: 'preset', presetId: red.id },
    });
    const flat = await h.ok<{ cue: CueRecord }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '2',
      recordAs: 'values',
    });
    expect(flat.cue.values[ids[0] as never]).toEqual({ ColorAdd_R: raw(1) });
  });

  it('updates an existing cue from the programmer', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(0.2) } },
    });
    await select(h, [ids[0] as string, ids[2] as string]);
    await h.ok('programmer.setIntensity', { level: 0.9 });
    const out = await h.ok<{ cue: CueRecord }>('cue.updateFromProgrammer', { cueId: cue.id });
    expect(out.cue.values[ids[0] as never]).toEqual({ Dimmer: raw(0.9) });
    expect(out.cue.values[ids[2] as never]).toEqual({ Dimmer: raw(0.9) });
  });
});

describe('recording presets', () => {
  it('filters by category, per fixture or global', async () => {
    const { h, ids, fixtures } = await rig();
    await select(h, [ids[0] as string, ids[1] as string]);
    await h.ok('programmer.setIntensity', { level: 0.5 });
    await h.ok('programmer.setColor', { color: { r: 0, g: 1, b: 0 } });

    const color = await h.ok<{ preset: Preset; created: boolean }>('preset.recordFromProgrammer', {
      category: 'Color',
      name: 'Green',
      clearProgrammer: false,
    });
    expect(color.preset.category).toBe('Color');
    expect(Object.keys(color.preset.values.byFixture).sort()).toEqual([ids[0], ids[1]].sort());
    expect(Object.keys(color.preset.values.byFixture[ids[0] as never] ?? {})).not.toContain(
      'Dimmer',
    );

    const global = await h.ok<{ preset: Preset }>('preset.recordFromProgrammer', {
      category: 'Intensity',
      global: true,
    });
    expect(global.preset.values.byFixture).toEqual({});
    expect(Object.keys(global.preset.values.byProfile)).toEqual([fixtures[0]?.profileId]);
    expect((await buffer(h)).values).toEqual({});
  });
});

describe('playback commands', () => {
  async function twoCues(r: Rig) {
    const { h, ids } = r;
    const list = await newCuelist(h);
    const timing = { fadeInSec: 0, fadeOutSec: 0 };
    const c1 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      timing,
      values: { [ids[0] as string]: { Dimmer: raw(1) } },
    });
    const c2 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      timing,
      values: { [ids[0] as string]: { Dimmer: raw(0.5) } },
    });
    return { list, c1, c2 };
  }

  it('go, back, jump and release drive the engine and report the cue', async () => {
    const r = await rig();
    const { h, dmx } = r;
    const { list, c1, c2 } = await twoCues(r);
    const go1 = await h.ok('cuelist.go', { cuelistId: list.id });
    expect(go1).toEqual({ cuelistId: list.id, activeCueId: c1.id, activeCueNumber: '1' });
    expect(dmx(0)).toBe(255);
    expect(await h.ok('cuelist.go', { cuelistId: list.id })).toMatchObject({
      activeCueNumber: '2',
    });
    expect(dmx(0)).toBe(128);

    const state = (await h.get<PlaybackState>('/playback')).body;
    expect(state.cuelists[0]).toMatchObject({
      cuelistId: list.id,
      activeCueNumber: '2',
      activeCueId: c2.id,
      nextCueNumber: null,
    });

    expect(await h.ok('cuelist.back', { cuelistId: list.id })).toMatchObject({
      activeCueNumber: '1',
    });
    expect(await h.ok('cuelist.jump', { cuelistId: list.id, cueNumber: '2' })).toMatchObject({
      activeCueId: c2.id,
    });
    expect((await h.run('cuelist.jump', { cuelistId: list.id, cueNumber: '9' })).status).toBe(404);
    const released = await h.ok('cuelist.release', { cuelistId: list.id, releaseTimeSec: 0 });
    expect(released).toMatchObject({ activeCueId: null, activeCueNumber: null });
    expect(dmx(0)).toBe(0);
  });

  it('masters, grand master and blackout apply to the playing look', async () => {
    const r = await rig();
    const { h, dmx } = r;
    const { list } = await twoCues(r);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await h.ok('cuelist.setMaster', { cuelistId: list.id, level: 0.5 });
    expect(dmx(0)).toBe(128);
    await h.ok('master.grand.set', { level: 0.5 });
    expect(dmx(0)).toBe(64);
    await h.ok('master.blackout.toggle', { on: true });
    expect(dmx(0)).toBe(0);
    const state = (await h.get<PlaybackState>('/playback')).body;
    expect(state).toMatchObject({ grandMaster: 0.5, blackout: true });
    await h.ok('master.blackout.toggle', { on: false });
    expect(dmx(0)).toBe(64);
    expect(await h.ok('cuelist.releaseAll', {})).toEqual({ released: 1 });
  });

  it('refuses transport for unknown cuelists and empty ones', async () => {
    const { h } = await rig();
    expect((await h.run('cuelist.go', { cuelistId: MISSING })).status).toBe(404);
    const empty = await newCuelist(h, 'Empty');
    expect((await h.run('cuelist.go', { cuelistId: empty.id })).status).toBe(409);
  });

  it('is blocked for API tokens by Show Lock, but not for operators in the UI', async () => {
    const r = await rig();
    const { h } = r;
    const { list } = await twoCues(r);
    const token = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    await h.ok('show.lock');
    const blocked = await h.run('cuelist.go', { cuelistId: list.id }, { token: token.secret });
    expect(blocked.status).toBe(423);
    expect(
      (await h.run('cuelist.go', { cuelistId: list.id }, { cookie: h.operator.cookie })).status,
    ).toBe(200);
  });

  it('survives the program being recompiled while a cuelist runs', async () => {
    const r = await rig();
    const { h, dmx, ids } = r;
    const { list } = await twoCues(r);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await h.ok('cue.create', {
      cuelistId: list.id,
      values: { [ids[1] as string]: { Dimmer: raw(1) } },
    });
    h.server.services.program.ensureFresh();
    expect(dmx(0)).toBe(255);
    const state = (await h.get<PlaybackState>('/playback')).body;
    expect(state.cuelists[0]?.activeCueNumber).toBe('1');
    expect(state.cuelists[0]?.nextCueNumber).toBe('2');
  });
});

describe('cue state and previews', () => {
  it('resolves a cue without playing it', async () => {
    const { h, ids, dmx } = await rig();
    const list = await newCuelist(h);
    const c1 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(0.6), ColorAdd_R: raw(1) } },
    });
    const c2 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      mode: 'tracking',
      values: { [ids[1] as string]: { Dimmer: raw(1) } },
    });
    const state = (await h.get<StatePreview>(`/cuelists/${list.id}/cues/${c2.id}/state`)).body;
    expect(state).toMatchObject({ cueId: c2.id, cueNumber: '2', merged: 'none' });
    expect(state.look[ids[1] as never]?.['Dimmer']?.source).toEqual({ kind: 'recorded' });
    expect(state.look[ids[0] as never]?.['Dimmer']?.source).toEqual({
      kind: 'tracked',
      cueId: c1.id,
      cueNumber: '1',
    });
    expect(state.fixtures).toHaveLength(3);
    const first = state.fixtures.find((f) => f.fixtureId === ids[0]);
    expect(first?.intensity).toBeCloseTo(0.6, 2);
    expect(first?.color.r).toBeGreaterThan(first?.color.g ?? 1);
    expect(Object.keys(state.slotValues).length).toBeGreaterThan(0);
    expect(dmx(0)).toBe(0);

    expect((await h.get(`/cuelists/${list.id}/cues/${MISSING}/state`)).status).toBe(404);
  });

  it('merged=live lays the cue over the live output', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    const c1 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      values: { [ids[0] as string]: { Dimmer: raw(0.6) } },
    });
    await select(h, [ids[2] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    const plain = (await h.get<StatePreview>(`/cuelists/${list.id}/cues/${c1.id}/state`)).body;
    const live = (await h.get<StatePreview>(`/cuelists/${list.id}/cues/${c1.id}/state?merged=live`))
      .body;
    expect(plain.fixtures.find((f) => f.fixtureId === ids[2])?.intensity).toBe(0);
    expect(live.fixtures.find((f) => f.fixtureId === ids[2])?.intensity).toBe(1);
    expect(live.fixtures.find((f) => f.fixtureId === ids[0])?.intensity).toBeCloseTo(0.6, 2);
  });
});

describe('parked values', () => {
  it('pins values above everything, persists them in the venue, and needs patch.edit', async () => {
    const { h, ids, dmx } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    expect(dmx(0)).toBe(255);
    const out = await h.ok<{ parked: Record<string, unknown> }>('fixture.park', {
      fixtureIds: [ids[0]],
      values: { Dimmer: raw(0) },
    });
    expect(Object.keys(out.parked)).toEqual([ids[0]]);
    h.server.services.program.ensureFresh();
    expect(dmx(0)).toBe(0);
    const venue = h.server.services.catalog.venues.require(h.venue.id);
    expect(Object.keys(venue.settings.parked)).toEqual([ids[0]]);
    expect(
      ((await h.get<{ parked: object }>('/parked')).body.parked as Record<string, unknown>)[
        ids[0] as string
      ],
    ).toBeDefined();
    expect(
      (
        await h.run(
          'fixture.park',
          { fixtureIds: [ids[0]], values: { Dimmer: raw(0) } },
          { cookie: h.programmer.cookie },
        )
      ).status,
    ).toBe(403);

    await h.ok('fixture.unpark', { fixtureIds: [ids[0]] });
    h.server.services.program.ensureFresh();
    expect(dmx(0)).toBe(255);
    expect((await h.get<{ parked: object }>('/parked')).body.parked).toEqual({});
  });
});

describe('M3 exit criterion', () => {
  it('select, set colour, record a preset and cues, GO, and edit the preset live', async () => {
    const { h, ids, dmx } = await rig();
    const group = (await h.ok<{ group: Group }>('group.record', { name: 'All', fixtureIds: ids }))
      .group;
    await h.ok('selection.set', { groupIds: [group.id] });
    await h.ok('programmer.setIntensity', { level: 1 });
    await h.ok('programmer.setColor', { color: { r: 0, g: 0, b: 1 } });
    expect([dmx(0, 3), dmx(1, 3), dmx(2, 3)]).toEqual([255, 255, 255]);

    const blue = (
      await h.ok<{ preset: Preset }>('preset.recordFromProgrammer', {
        category: 'Color',
        name: 'Blue',
        clearProgrammer: false,
      })
    ).preset;
    const list = await newCuelist(h);
    await h.ok('cue.record', { cuelistId: list.id, cueNumber: '1', clearProgrammer: true });
    // The programmer output is released once the program has the new cue.
    h.server.services.program.ensureFresh();
    expect(dmx(0, 3)).toBe(0);

    // Cue 2 uses the preset by reference on one fixture.
    await h.ok('selection.set', { fixtureIds: [ids[0]] });
    await h.ok('programmer.setIntensity', { level: 1 });
    await h.ok('programmer.applyPreset', { presetId: blue.id });
    const two = await h.ok<{ cue: CueRecord }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '2',
    });
    expect(two.cue.values[ids[0] as never]).toMatchObject({
      Preset_Color: { kind: 'preset', presetId: blue.id },
    });

    await h.ok('cuelist.go', { cuelistId: list.id });
    expect([dmx(0), dmx(1), dmx(2)]).toEqual([255, 255, 255]);
    expect(dmx(0, 3)).toBe(255);
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(dmx(0, 3)).toBe(255);

    // Editing the preset changes what the playing cue shows once the program recompiles.
    await h.ok('preset.update', {
      presetId: blue.id,
      values: { byFixture: { set: { [ids[0] as string]: { ColorAdd_B: raw(0.5) } } } },
    });
    h.server.services.program.ensureFresh();
    expect(dmx(0, 3)).toBe(128);

    const diag = (await h.get<ProgramDiagnostics>('/program/diagnostics')).body;
    expect(diag.error).toBeNull();
  });
});
