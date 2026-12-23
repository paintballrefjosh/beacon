import {
  applyEffect,
  compileEffects,
  deserializeProgramEffect,
  effectTemplateSchema,
  newId,
} from '@beacon/core';
import type {
  CueRecord,
  CuelistRecord,
  EffectId,
  EffectInstance,
  EffectTemplate,
  Preset,
  ProgrammerState,
  StatePreview,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { api, createShow, createToken, disposeAll, v1 } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { TestSocket } from './ws-helpers.js';
import { closeSockets } from './ws-helpers.js';

afterEach(async () => {
  closeSockets();
  await disposeAll();
});

const RED = { r: 1, g: 0, b: 0, whiteBoost: false };
const BLUE = { r: 0, g: 0, b: 1, whiteBoost: false };
const WHITE = { r: 1, g: 1, b: 1, whiteBoost: true };

const chase = (extra: Record<string, unknown> = {}) => ({
  id: newId<EffectId>(),
  name: 'Chase',
  targets: {},
  kind: 'color-chase',
  attributes: 'Color',
  colors: [RED, BLUE, WHITE],
  rate: { mode: 'tempo', multiplier: 1 },
  size: 1,
  phase: { start: 0, spreadDeg: 360 },
  ...extra,
});

const pulse = (extra: Record<string, unknown> = {}) => ({
  id: newId<EffectId>(),
  name: 'Pulse',
  targets: {},
  kind: 'waveform',
  attributes: ['Dimmer'],
  waveform: 'sine',
  rate: { mode: 'hz', hz: 1 },
  size: 0.5,
  ...extra,
});

/** An open show with four RGBW pars (Dimmer, R, G, B, W) at 1, 9, 17 and 25 in universe 1. */
async function rig() {
  const h = await harness();
  const fixtures = await addFixtures(h, rgbwPar(), { count: 4, universe: 1, startAddress: 1 }, 1);
  const ids = fixtures.map((f): string => f.id);
  const engine = h.server.services.engine as unknown as FakeEngine;
  return { h, ids, engine };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

async function newCuelist(h: Harness, name = 'Main') {
  return h.ok<CuelistRecord>('cuelist.create', { name });
}

const cuesOf = async (h: Harness, cuelistId: string) =>
  (await h.get<CueRecord[]>(`/cuelists/${cuelistId}/cues`)).body;

const programmerOf = async (h: Harness) => (await h.get<ProgrammerState>('/programmer')).body;

const select = (h: Harness, fixtureIds: string[]) => h.ok('selection.set', { fixtureIds });

type SetEffectOut = { effect: EffectInstance; mode: 'live' | 'blind' };

describe('programmer effects', () => {
  it('live effects reach the engine; blind ones never do', async () => {
    const { h, ids, engine } = await rig();
    await select(h, [ids[0] as string, ids[1] as string]);

    // Empty targets default to the selection.
    const out = await h.ok<SetEffectOut>('programmer.setEffect', { effect: chase() });
    expect(out.mode).toBe('live');
    expect(out.effect.targets).toEqual({ fixtureIds: [ids[0], ids[1]] });
    expect(engine.programmerEffects.map((e) => e.id)).toEqual([out.effect.id]);
    expect(engine.programmerEffects[0]?.kind).toBe('chase');
    expect((await programmerOf(h)).effects.map((e) => e.id)).toEqual([out.effect.id]);
    expect((await programmerOf(h)).programEffects.map((e) => e.id)).toEqual([out.effect.id]);

    // Replacing by id keeps one effect.
    const again = await h.ok<SetEffectOut>('programmer.setEffect', {
      effect: { ...out.effect, name: 'Renamed' },
    });
    expect(again.effect.name).toBe('Renamed');
    expect((await programmerOf(h)).effects).toHaveLength(1);

    const second = await h.ok<SetEffectOut>('programmer.setEffect', {
      effect: pulse({ targets: { fixtureIds: [ids[2]] } }),
    });
    expect(engine.programmerEffects).toHaveLength(2);
    expect(await h.ok('programmer.removeEffect', { effectId: second.effect.id })).toEqual({
      removed: true,
    });
    expect(engine.programmerEffects).toHaveLength(1);
    expect(await h.ok('programmer.clearEffects')).toEqual({ cleared: 1 });
    expect(engine.programmerEffects).toHaveLength(0);

    // Blind (a token without programmer.live): staged and previewed only.
    const { secret: token } = await createToken(h.server, h.admin.cookie, {
      permissions: ['show.view', 'program.edit'],
    });
    const calls = engine.programmerEffectCalls.length;
    const blind = await h.run<SetEffectOut>(
      'programmer.setEffect',
      { effect: chase({ targets: { fixtureIds: [ids[0], ids[1]] } }) },
      { token },
    );
    expect(blind.status).toBe(200);
    expect(blind.body.mode).toBe('blind');
    const effectId = blind.body.effect.id;
    expect(engine.programmerEffectCalls.length).toBe(calls);
    expect(engine.programmerEffects).toHaveLength(0);
    const preview = (await api<StatePreview>(h.server, 'GET', v1('/preview/programmer'), { token }))
      .body;
    expect(preview.effects.map((e) => [e.effect.id, e.source])).toEqual([
      [effectId, { kind: 'programmer' }],
    ]);
    expect(preview.programEffects.map((e) => e.id)).toEqual([effectId]);
    // The live output (programmer layer) shows none of it.
    expect((await programmerOf(h)).programEffects).toEqual([]);
  });

  it('needs targets or a selection, and known fixtures', async () => {
    const { h, ids } = await rig();
    const none = await h.run('programmer.setEffect', { effect: chase() });
    expect(none.status).toBe(409);
    const unknown = await h.run('programmer.setEffect', {
      effect: chase({ targets: { fixtureIds: ['01a1ec2e-9b93-74c4-a4e2-d5f683e26927'] } }),
    });
    expect(unknown.status).toBe(404);
    const missingColors = await h.run('programmer.setEffect', {
      effect: chase({ colors: undefined, targets: { fixtureIds: [ids[0]] } }),
    });
    expect(missingColors.status).toBe(400);
  });

  it('programmer.clear clears effects too, and the effects of several actors merge', async () => {
    const { h, ids, engine } = await rig();
    const a = await h.ok<SetEffectOut>('programmer.setEffect', {
      effect: chase({ targets: { fixtureIds: [ids[0]] } }),
    });
    const b = await h.ok<SetEffectOut>(
      'programmer.setEffect',
      { effect: pulse({ targets: { fixtureIds: [ids[1]] } }) },
      { cookie: h.admin2.cookie },
    );
    expect(engine.programmerEffects.map((e) => e.id).sort()).toEqual(
      [a.effect.id, b.effect.id].sort(),
    );
    await h.ok('programmer.clear');
    expect((await programmerOf(h)).effects).toEqual([]);
    expect(engine.programmerEffects.map((e) => e.id)).toEqual([b.effect.id]);
  });

  it('is a program edit: operators cannot use it', async () => {
    const { h, ids } = await rig();
    const body = { effect: chase({ targets: { fixtureIds: [ids[0]] } }) };
    expect((await h.run('programmer.setEffect', body, { cookie: h.operator.cookie })).status).toBe(
      403,
    );
  });
});

describe('overlapping effects', () => {
  it('refuses a second effect on attributes a fixture already has an effect on', async () => {
    const { h, ids } = await rig();
    const [a, b] = ids as [string, string];
    await select(h, [a]);
    const first = chase();
    await h.ok('programmer.setEffect', { effect: first });
    // Another attribute of the same fixture is fine, and so is the same effect again.
    await h.ok('programmer.setEffect', { effect: pulse() });
    await h.ok('programmer.setEffect', { effect: { ...first, size: 0.5 } });
    // A second color effect is not.
    const res = await h.run('programmer.setEffect', { effect: chase({ name: 'Second chase' }) });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('Second chase');
    // Nor is one that merely includes the fixture.
    const mixed = await h.run('programmer.setEffect', {
      effect: chase({ targets: { fixtureIds: [b, a] } }),
    });
    expect(mixed.status).toBe(409);
    // A fixture without a color effect takes it.
    await h.ok('programmer.setEffect', { effect: chase({ targets: { fixtureIds: [b] } }) });
  });

  it('refuses an FX preset whose effects overlap the ones already on the fixtures', async () => {
    const { h, ids } = await rig();
    const [a, b] = ids as [string, string];
    await select(h, [a]);
    await h.ok('programmer.setEffect', { effect: pulse() });
    const rec = await h.ok<{ preset: Preset }>('preset.recordFromOutput', {
      category: 'Effects',
      name: 'Pulse FX',
    });
    // Fixture a still pulses: the preset would drive its dimmer twice.
    const clash = await h.run('programmer.applyPreset', { presetId: rec.preset.id });
    expect(clash.status).toBe(409);
    // Fixture b has a color effect only: the preset applies.
    await select(h, [b]);
    await h.ok('programmer.setEffect', { effect: chase() });
    await h.ok('programmer.applyPreset', { presetId: rec.preset.id });
  });
});

describe('recording effects', () => {
  it('cue.record stores them (merge by id, replace, insert) and clears the programmer', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    await select(h, [ids[0] as string, ids[1] as string]);
    const a = await h.ok<SetEffectOut>('programmer.setEffect', { effect: chase() });

    // An effects-only programmer is a valid recording.
    const first = await h.ok<{ cue: CueRecord; created: boolean }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '1',
    });
    expect(first.created).toBe(true);
    expect(first.cue.effects.map((e) => e.id)).toEqual([a.effect.id]);
    expect((await programmerOf(h)).effects).toEqual([]);

    // Merge: a new id is added, a known id replaced.
    await select(h, [ids[2] as string]);
    const b = await h.ok<SetEffectOut>('programmer.setEffect', { effect: pulse() });
    await h.ok('programmer.setEffect', {
      effect: { ...a.effect, name: 'Faster', rate: { mode: 'tempo', multiplier: 2 } },
    });
    const merged = await h.ok<{ cue: CueRecord; created: boolean }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '1',
    });
    expect(merged.created).toBe(false);
    expect(merged.cue.effects.map((e) => [e.id, e.name])).toEqual([
      [a.effect.id, 'Faster'],
      [b.effect.id, 'Pulse'],
    ]);

    // Replace: only the programmer's effects remain.
    const c = await h.ok<SetEffectOut>('programmer.setEffect', {
      effect: pulse({ targets: { fixtureIds: [ids[3]] } }),
    });
    const replaced = await h.ok<{ cue: CueRecord }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '1',
      mode: 'replace',
    });
    expect(replaced.cue.effects.map((e) => e.id)).toEqual([c.effect.id]);

    // Insert makes a new cue.
    await h.ok('programmer.setEffect', { effect: chase({ targets: { fixtureIds: [ids[0]] } }) });
    const inserted = await h.ok<{ cue: CueRecord; created: boolean }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '2',
      mode: 'insert',
    });
    expect(inserted.created).toBe(true);
    expect(inserted.cue.effects).toHaveLength(1);
    expect(await cuesOf(h, list.id)).toHaveLength(2);

    // Nothing in the programmer and nothing to snapshot: still refused.
    expect((await h.run('cue.record', { cuelistId: list.id, cueNumber: '9' })).status).toBe(409);
  });

  it('a blocked cue recorded while another plays keeps the active effects', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    await select(h, [ids[0] as string]);
    const a = await h.ok<SetEffectOut>('programmer.setEffect', { effect: chase() });
    await h.ok('cue.record', { cuelistId: list.id, cueNumber: '1' });
    await h.ok('cuelist.go', { cuelistId: list.id });
    await sleep(60);
    await select(h, [ids[1] as string]);
    const b = await h.ok<SetEffectOut>('programmer.setEffect', { effect: pulse() });
    const next = await h.ok<{ cue: CueRecord }>('cue.record', {
      cuelistId: list.id,
      cueNumber: '2',
    });
    expect(next.cue.mode).toBe('blocked');
    expect(next.cue.effects.map((e) => e.id)).toEqual([a.effect.id, b.effect.id]);
  });

  it('applying an FX preset starts its effects', async () => {
    const { h, ids, engine } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setEffect', { effect: chase() });
    await h.ok('programmer.setIntensity', { level: 1 });
    // A preset recorded from the output keeps the running effects (includeEffects).
    const rec = await h.ok<{ preset: Preset }>('preset.recordFromOutput', {
      category: 'All',
      name: 'FX',
      includeEffects: true,
    });
    await h.ok('programmer.clear');
    await until(() => engine.programmerEffects.length === 0, 'the programmer effects to clear');
    await select(h, [ids[0] as string]);
    await h.ok('programmer.applyPreset', { presetId: rec.preset.id });
    await until(() => engine.programmerEffects.length === 1, 'the preset effect to start');
    expect(engine.programmerEffects[0]?.id).toBe(`${rec.preset.id}:${rec.preset.effects?.[0]?.id}`);
  });

  it('an FX preset runs its effects on whichever fixtures it is applied to', async () => {
    const { h, ids, engine } = await rig();
    const [a, b, c, d] = ids as [string, string, string, string];
    await select(h, [a]);
    const mine = await h.ok<SetEffectOut>('programmer.setEffect', { effect: pulse() });
    await select(h, [b]);
    await h.ok('programmer.setEffect', { effect: chase() });
    await until(() => engine.programmerEffects.length === 2, 'both effects to start');
    const recordedSlots = [...(engine.programmerEffects[0]?.slots ?? [])];

    // The Effects category records only the effects of the selected fixture, without targets.
    await select(h, [a]);
    const rec = await h.ok<{ preset: Preset }>('preset.recordFromOutput', {
      category: 'Effects',
      name: 'Pulse FX',
    });
    expect(rec.preset.category).toBe('Effects');
    expect(rec.preset.values).toEqual({ byFixture: {}, byProfile: {} });
    expect(rec.preset.effects?.map((e) => [e.id, e.targets])).toEqual([[mine.effect.id, {}]]);

    await h.ok('programmer.clear');
    await until(() => engine.programmerEffects.length === 0, 'the programmer effects to clear');
    // It has no values, yet it applies to the fixtures it is given and plays on them.
    await select(h, [c, d]);
    const applied = await h.ok<{ applied: number; skipped: string[] }>('programmer.applyPreset', {
      presetId: rec.preset.id,
    });
    expect(applied).toMatchObject({ applied: 2, skipped: [] });
    await until(() => engine.programmerEffects.length === 1, 'the preset effect to start');
    const running = engine.programmerEffects[0]!;
    expect(running.id).toBe(`${rec.preset.id}:${mine.effect.id}`);
    expect(running.slots).toHaveLength(2);
    expect([...running.slots].some((slot) => recordedSlots.includes(slot))).toBe(false);
  });

  it('with only the Effects type and no effect on the selection there is nothing to record', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    const res = await h.run('preset.recordFromOutput', { category: 'Effects' });
    expect(res.status).toBe(409);
  });
});

describe('cue.stopEffects', () => {
  it('stops inherited effects in a tracking cue, not in a blocked one', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    const fxA = pulse({ targets: { fixtureIds: [ids[0]] } }) as unknown as EffectInstance;
    const fxB = pulse({ targets: { fixtureIds: [ids[1]] } }) as unknown as EffectInstance;
    const c1 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      number: '1',
      mode: 'tracking',
      effects: [fxA, fxB],
    });
    const c2 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      number: '2',
      mode: 'tracking',
      stopEffects: [fxA.id],
    });
    expect(c2.stopEffects).toEqual([fxA.id]);
    const c3 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      number: '3',
      mode: 'tracking',
    });
    const c4 = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      number: '4',
      mode: 'blocked',
      stopEffects: [fxB.id],
    });

    const ids_ = async (cue: CueRecord) =>
      (await h.get<StatePreview>(`/cuelists/${list.id}/cues/${cue.id}/state`)).body.effects.map(
        (e) => [e.effect.id, e.source.kind],
      );
    expect(await ids_(c1)).toEqual([
      [fxA.id, 'recorded'],
      [fxB.id, 'recorded'],
    ]);
    expect(await ids_(c2)).toEqual([[fxB.id, 'tracked']]);
    expect(await ids_(c3)).toEqual([[fxB.id, 'tracked']]);
    // A blocked cue ignores stopEffects and has only its own effects.
    expect(await ids_(c4)).toEqual([]);

    // cue.update sets and clears it.
    const set = await h.ok<CueRecord>('cue.update', { cueId: c3.id, stopEffects: [fxB.id] });
    expect(set.stopEffects).toEqual([fxB.id]);
    expect(await ids_(set)).toEqual([]);
    const cleared = await h.ok<CueRecord>('cue.update', { cueId: c3.id, stopEffects: null });
    expect(cleared.stopEffects).toBeUndefined();
    expect(await ids_(cleared)).toEqual([[fxB.id, 'tracked']]);
  });

  it('patches own and stopped effects without touching the ones it does not name', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    const own = [0, 1, 2].map(
      (n) => pulse({ targets: { fixtureIds: [ids[n % 2]] } }) as unknown as EffectInstance,
    );
    const other = [0, 1].map(
      (n) => pulse({ targets: { fixtureIds: [ids[n]] } }) as unknown as EffectInstance,
    );
    const cue = await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      number: '1',
      mode: 'tracking',
      effects: own,
      stopEffects: [other[0]?.id],
    });
    const patched = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      name: 'One step',
      values: { [ids[0] as string]: { Dimmer: { kind: 'raw', value: 1 } } },
      effectsPatch: { remove: [own[1]?.id] },
      stopEffectsPatch: { add: [other[1]?.id] },
    });
    expect(patched.effects.map((e) => e.id)).toEqual([own[0]?.id, own[2]?.id]);
    expect(patched.stopEffects).toEqual([other[0]?.id, other[1]?.id]);
    expect(patched.name).toBe('One step');

    // The whole call is one undo step.
    expect((await h.ok<{ applied: number }>('undo')).applied).toBe(1);
    const back = (await h.get<{ cues: CueRecord[] }>(`/cuelists/${list.id}`)).body.cues[0];
    expect(back).toMatchObject({ name: '', stopEffects: [other[0]?.id], values: {} });
    expect(back?.effects).toHaveLength(3);

    const resumed = await h.ok<CueRecord>('cue.update', {
      cueId: cue.id,
      stopEffectsPatch: { remove: [other[0]?.id] },
    });
    expect(resumed.stopEffects).toBeUndefined();
    expect(resumed.effects).toHaveLength(3);

    for (const clash of [
      { effects: [], effectsPatch: { remove: [] } },
      { stopEffects: [], stopEffectsPatch: { add: [] } },
    ]) {
      expect((await h.run('cue.update', { cueId: cue.id, ...clash })).status).toBe(400);
    }
  });
});

describe('effect library', () => {
  it('creates, lists, updates and deletes templates; undo restores them; events fire', async () => {
    const { h } = await rig();
    h.events.length = 0;
    const created = await h.ok<EffectTemplate>('effect.create', {
      effect: chase({ id: undefined, name: 'Ignored' }),
      name: 'Rainbow',
    });
    expect(created.name).toBe('Rainbow');
    expect(created.targets).toEqual({});
    expect(effectTemplateSchema.safeParse(created).success).toBe(true);
    expect(h.events.filter((e) => e.entity === 'effect' && e.op === 'create')).toHaveLength(1);

    const listed = (await h.get<EffectTemplate[]>('/effects')).body;
    expect(listed.map((e) => e.id)).toEqual([created.id]);
    expect((await h.get<EffectTemplate>(`/effects/${created.id}`)).body.name).toBe('Rainbow');

    const updated = await h.ok<EffectTemplate>('effect.update', {
      effectId: created.id,
      patch: { name: 'Rainbow 2', rate: { mode: 'tempo', multiplier: 0.5 } },
    });
    expect(updated).toMatchObject({ name: 'Rainbow 2', rate: { mode: 'tempo', multiplier: 0.5 } });
    expect(h.events.some((e) => e.entity === 'effect' && e.op === 'update')).toBe(true);
    // The patch must leave a valid effect.
    expect(
      (await h.run('effect.update', { effectId: created.id, patch: { colors: null } })).status,
    ).toBe(400);

    // Through REST.
    const posted = await h.run('effect.create', { effect: pulse({ id: undefined }) });
    expect(posted.status).toBe(200);
    const rest = await h.get<EffectTemplate[]>('/effects');
    expect(rest.body.map((e) => e.name).sort()).toEqual(['Pulse', 'Rainbow 2']);

    await h.ok('effect.delete', { effectId: created.id });
    expect((await h.get('/effects/' + created.id)).status).toBe(404);
    expect(h.events.some((e) => e.entity === 'effect' && e.op === 'delete')).toBe(true);

    // Undo the delete, the update and the create (the pulse was created last).
    await h.ok('undo', { steps: 2 });
    expect((await h.get<EffectTemplate>(`/effects/${created.id}`)).body.name).toBe('Rainbow 2');
    await h.ok('undo');
    expect((await h.get<EffectTemplate>(`/effects/${created.id}`)).body.name).toBe('Rainbow');
    await h.ok('undo');
    expect((await h.get<EffectTemplate[]>('/effects')).body).toEqual([]);
  });

  it('uses the REST routes for CRUD', async () => {
    const { h } = await rig();
    const cookie = h.admin.cookie;
    const made = await api<EffectTemplate>(h.server, 'POST', v1('/effects'), {
      cookie,
      body: { effect: chase({ id: undefined, name: 'Via REST' }) },
    });
    expect(made.status).toBe(201);
    const id = made.body.id;
    const patched = await api<EffectTemplate>(h.server, 'PATCH', v1(`/effects/${id}`), {
      cookie,
      body: { size: 0.8 },
    });
    expect(patched.body.size).toBe(0.8);
    expect((await api(h.server, 'DELETE', v1(`/effects/${id}`), { cookie })).status).toBe(200);
    expect((await api(h.server, 'GET', v1(`/effects/${id}`), { cookie })).status).toBe(404);
  });

  it('needs program.edit', async () => {
    const { h } = await rig();
    const body = { effect: chase({ id: undefined }) };
    expect((await h.run('effect.create', body, { cookie: h.operator.cookie })).status).toBe(403);
  });
});

describe('tempo', () => {
  it('tempo.set drives the engine, persists in the show and is pushed over WebSocket', async () => {
    const { h, engine } = await rig();
    const baseUrl = await h.server.listen();
    const socket = await TestSocket.connect(baseUrl, { cookie: h.admin.cookie });
    socket.send({ type: 'subscribe', id: 's1', topics: ['playback'] });
    await socket.waitFor(
      (m) => m.type === 'event' && (m.data as { type?: string })?.type === 'tempo',
    );
    socket.messages.length = 0;

    expect(await h.ok('tempo.set', { bpm: 96 })).toEqual({ bpm: 96 });
    expect(engine.tempoCalls).toContain('set:96');
    const tempoEvent = await socket.waitFor(
      (m) =>
        m.type === 'event' &&
        m.topic === 'playback' &&
        (m.data as { type?: string; tempo?: { bpm: number } })?.type === 'tempo' &&
        (m.data as { tempo: { bpm: number } }).tempo.bpm === 96,
    );
    expect(
      (tempoEvent.data as { tempo: { beatPhase: number } }).tempo.beatPhase,
    ).toBeGreaterThanOrEqual(0);

    const playback = (await h.get<{ tempo: { bpm: number; beatPhase: number } }>('/playback')).body;
    expect(playback.tempo.bpm).toBe(96);
    const shows = (await h.get<{ id: string; settings: { tempoBpm: number } }[]>('/shows')).body;
    expect(shows.find((s) => s.id === h.show.id)?.settings.tempoBpm).toBe(96);

    // Bounds are validated.
    expect((await h.run('tempo.set', { bpm: 5 })).status).toBe(400);
    expect((await h.run('tempo.set', { bpm: 400 })).status).toBe(400);
  });

  it('tempo.tap derives the BPM from the taps', async () => {
    const { h, engine } = await rig();
    const bpms: number[] = [];
    for (let i = 0; i < 4; i++) {
      const out = await h.ok<{ bpm: number }>('tempo.tap');
      bpms.push(out.bpm);
      await sleep(500);
    }
    expect(engine.tempoCalls.filter((c) => c.startsWith('tap:'))).toHaveLength(4);
    const last = bpms[bpms.length - 1] as number;
    expect(last).toBeGreaterThan(90);
    expect(last).toBeLessThan(150);
    const shows = (await h.get<{ id: string; settings: { tempoBpm: number } }[]>('/shows')).body;
    expect(shows.find((s) => s.id === h.show.id)?.settings.tempoBpm).toBeCloseTo(last, 0);
  });

  it('restores the show tempo when it is opened again', async () => {
    const { h, engine } = await rig();
    await h.ok('tempo.set', { bpm: 140 });
    const other = await createShow(h.server, h.admin.cookie, h.venue.id);
    await h.ok('show.open', { showId: other.id });
    await sleep(100);
    // A show that never had a tempo set runs at the default.
    expect((await h.get<{ tempo: { bpm: number } }>('/playback')).body.tempo.bpm).toBe(120);
    engine.tempoCalls.length = 0;
    await h.ok('show.open', { showId: h.show.id });
    await sleep(100);
    expect(engine.tempoCalls).toContain('set:140');
    expect((await h.get<{ tempo: { bpm: number } }>('/playback')).body.tempo.bpm).toBe(140);
  });
});

describe('serialized effects', () => {
  it('cue state programEffects evaluate like the engine-side compile', async () => {
    const { h, ids } = await rig();
    const list = await newCuelist(h);
    await select(h, [ids[0] as string, ids[1] as string, ids[2] as string]);
    await h.ok('programmer.setEffect', { effect: chase() });
    await h.ok('programmer.setEffect', { effect: pulse() });
    const rec = await h.ok<{ cue: CueRecord }>('cue.record', { cuelistId: list.id });
    const state = (await h.get<StatePreview>(`/cuelists/${list.id}/cues/${rec.cue.id}/state`)).body;
    expect(state.effects).toHaveLength(2);
    expect(state.programEffects.map((e) => e.id)).toEqual(state.effects.map((e) => e.effect.id));
    expect(state.programEffects[0]?.slotKeys.length).toBeGreaterThan(0);

    const compiled = h.server.services.program.ensureFresh();
    expect(compiled).not.toBeNull();
    if (!compiled) return;
    const direct = compileEffects(
      state.effects.map((e) => e.effect),
      compiled.ctx,
      [],
    );
    // Wire round trip, then through a layout lookup built from the program's slot keys.
    const wire = JSON.parse(JSON.stringify(state.programEffects)) as typeof state.programEffects;
    const slotCount = compiled.program.slots.length;
    for (let k = 0; k < direct.length; k++) {
      const back = deserializeProgramEffect(wire[k] as never, (key) =>
        compiled.ctx.index.indexOfKey(key),
      );
      const want = direct[k];
      expect(want).toBeDefined();
      if (!want) continue;
      for (const cycles of [0, 0.13, 0.5, 0.77, 1.9]) {
        const base = new Float32Array(slotCount).fill(0.25);
        const a = new Float32Array(base);
        const b = new Float32Array(base);
        applyEffect(want, cycles, 1, base, a);
        applyEffect(back, cycles, 1, base, b);
        expect([...b]).toEqual([...a]);
      }
    }
  });
});
