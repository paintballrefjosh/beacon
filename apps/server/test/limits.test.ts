import type {
  AttributeValue,
  AuditEntry,
  Compliance,
  CueRecord,
  CuelistRecord,
  EffectInstance,
  LimitActivityPage,
  LimitNotice,
  LimitRule,
  Limits,
  Preset,
  ProgrammerBuffer,
} from '@beacon/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SystemDb } from '../src/system/system-db.js';
import { createToken, disposeAll } from './helpers.js';
import { callTool, mcpClient, mcpRig, textOf } from './mcp-helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';

afterEach(disposeAll);

const raw = (value: number): AttributeValue => ({ kind: 'raw', value });

async function rig(rule: object | null = {}) {
  const h = await harness();
  const pars = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  const ids = pars.map((f) => f.id as string) as [string, string, string];
  const house = ids.slice(0, 2);
  const draft = {
    name: 'House lights',
    notes: 'They stay readable',
    mode: 'restrict',
    applyTo: { fixtureIds: house },
    attributes: 'Intensity',
    constraint: { kind: 'range', min: 0.2, max: 0.8 },
    ...rule,
  };
  const made = rule ? await h.ok<LimitRule>('limit.create', { rule: draft }) : null;
  const prog = { cookie: h.programmer.cookie };
  const op = { cookie: h.operator.cookie };
  const notices: LimitNotice[] = [];
  h.server.services.bus.subscribe((e) => {
    if (e.topic === 'limits') notices.push(e.data as LimitNotice);
  });
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Main' });
  const cue = (body: object, as = prog) =>
    h.ok<CueRecord>('cue.create', { cuelistId: list.id, mode: 'tracking', ...body }, as);
  const everyone = (value: AttributeValue) =>
    Object.fromEntries(ids.map((id) => [id, { Dimmer: value }]));
  const full = (as: { cookie: string }) =>
    h.ok<{ preset: Preset }>(
      'preset.record',
      { category: 'Intensity', number: 1, name: 'Full', values: { byFixture: everyone(raw(1)) } },
      as,
    );
  const compliance = async () => (await h.get<Compliance>('/compliance')).body.items;
  return { h, ids, house, draft, made, prog, op, notices, list, cue, everyone, full, compliance };
}

const swing = (fixtureIds: string[], min: number, max: number, mode = 'absolute') => ({
  id: crypto.randomUUID(),
  name: 'Pulse',
  kind: 'waveform',
  waveform: 'sine',
  mode,
  attributes: 'Intensity',
  rate: { mode: 'hz', hz: 1 },
  offset: min,
  size: max - min,
  targets: { fixtureIds },
});

describe('who may change limits', () => {
  it('is admins only, and Operators can never be given it', async () => {
    const { h, draft, made, prog, op, compliance } = await rig();
    for (const as of [prog, op]) {
      expect((await h.run('limit.create', { rule: draft }, as)).status).toBe(403);
      expect((await h.run('compliance.fix', {}, as)).status).toBe(403);
      expect((await h.get('/compliance', as.cookie)).status).toBe(403);
      expect((await h.get<Limits>('/limits', as.cookie)).body.rules).toEqual([made]);
    }
    await h.ok('role.setPermissions', { overrides: { operator: { 'limits.manage': true } } });
    expect((await h.run('limit.create', { rule: draft }, op)).status).toBe(403);
    expect(await compliance()).toEqual([]);
  });

  it('refuses rules that cannot both be met, unknown fixtures, and undoes as one step', async () => {
    const { h, draft, made } = await rig();
    const clash = { ...draft, name: 'Dark', constraint: { kind: 'range', max: 0.1 } };
    const refused = await h.run('limit.create', { rule: clash });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain('House lights');
    const missing = { ...draft, applyTo: { fixtureIds: [crypto.randomUUID()] } };
    expect((await h.run('limit.create', { rule: missing })).status).toBe(404);
    await h.ok('limit.delete', { ruleId: made?.id });
    expect((await h.get<Limits>('/limits')).body.rules).toEqual([]);
    await h.ok('undo');
    expect((await h.get<Limits>('/limits')).body.rules).toEqual([made]);
  });
});

describe('a limit that restricts', () => {
  it('holds Live, tells the person once with the reason, and leaves other lights alone', async () => {
    const { h, ids, prog, notices } = await rig();
    const [a, , c] = ids;
    await h.ok(
      'programmer.setValues',
      { values: { [a]: { Dimmer: raw(1) }, [c]: { Dimmer: raw(1) } } },
      prog,
    );
    const live = (await h.get<ProgrammerBuffer>('/programmer', prog.cookie)).body.values as never;
    expect(live).toEqual({ [a]: { Dimmer: raw(0.8) }, [c]: { Dimmer: raw(1) } });
    expect(notices).toHaveLength(1);
    expect(notices[0]?.hits).toEqual([
      expect.objectContaining({
        ruleName: 'House lights',
        notes: 'They stay readable',
        outcome: 'clamped',
        fixtureId: a,
        asked: 1,
        allowed: 0.8,
      }),
    ]);
  });

  it('holds a preset at the limit, unlinks those lights and says which preset', async () => {
    const { h, ids, prog, notices, full } = await rig();
    // An admin may record past the limit.
    const { preset } = await full({ cookie: h.admin.cookie });
    expect(notices.at(-1)?.hits.every((hit) => hit.outcome === 'override')).toBe(true);
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: ids }, prog);
    const values = (await h.get<ProgrammerBuffer>('/programmer', prog.cookie)).body
      .values as Record<string, Record<string, AttributeValue>>;
    expect(values[ids[0]]?.['Dimmer']).toEqual(raw(0.8));
    expect(JSON.stringify(values[ids[0]])).not.toContain('"kind":"preset"');
    expect(values[ids[2]]).toEqual({ Preset_Intensity: { kind: 'preset', presetId: preset.id } });
    expect(notices.at(-1)?.hits).toEqual([
      expect.objectContaining({ fixtureId: ids[0], outcome: 'clamped', presetId: preset.id }),
      expect.objectContaining({ fixtureId: ids[1], outcome: 'clamped', presetId: preset.id }),
    ]);
  });

  it('holds cues, presets and effects, but not values that were already there', async () => {
    const { h, ids, house, prog, cue, everyone, full, draft } = await rig(null);
    const old = await cue({ name: 'Before', values: everyone(raw(1)) });
    await h.ok('limit.create', { rule: draft });
    const renamed = await h.ok<CueRecord>('cue.update', { cueId: old.id, name: 'Still' }, prog);
    expect(renamed.values).toEqual(everyone(raw(1)));

    const fresh = await cue({ name: 'After', values: everyone(raw(0)) });
    expect(fresh.values[ids[0] as never]).toEqual({ Dimmer: raw(0.2) });
    expect(fresh.values[ids[2] as never]).toEqual({ Dimmer: raw(0) });

    const { preset } = await full(prog);
    expect(preset.values.byFixture[ids[1] as never]).toEqual({ Dimmer: raw(0.8) });

    const { effect } = await h.ok<{ effect: EffectInstance }>(
      'cue.setEffect',
      { cueId: fresh.id, effect: swing(house, 0, 1) },
      prog,
    );
    expect(effect.offset).toBeCloseTo(0.2);
    expect(effect.offset + effect.size).toBeCloseTo(0.8);
  });

  it('holds highlight too, unless the limit says it need not or an admin does it', async () => {
    const { h, ids, made, draft, prog } = await rig();
    const level = () => h.server.services.engine.getUniverse(1)[0];
    const highlight = async (as: { cookie: string }) => {
      await h.ok('selection.set', { fixtureIds: [ids[0]] }, as);
      await h.ok('programmer.highlight', { on: true }, as);
      const seen = level();
      await h.ok('programmer.highlight', { on: false }, as);
      return seen;
    };
    expect(await highlight(prog)).toBe(204);
    expect(await highlight({ cookie: h.admin.cookie })).toBe(255);
    await h.ok('limit.update', { ruleId: made?.id, rule: { ...draft, highlightObeys: false } });
    expect(await highlight(prog)).toBe(255);
  });

  it('holds masters and refuses Blackout when it is not allowed', async () => {
    const { h, op, list, notices } = await rig();
    await h.ok('masterLimit.set', {
      master: 'grand',
      limit: { mode: 'restrict', min: 0.5, blackout: 'deny' },
    });
    await h.ok('masterLimit.set', { master: list.id, limit: { mode: 'restrict', max: 0.7 } });
    expect(await h.ok('master.grand.set', { level: 0.1 }, op)).toEqual({ level: 0.5 });
    expect(await h.ok('cuelist.setMaster', { cuelistId: list.id, level: 1 }, op)).toMatchObject({
      level: 0.7,
    });
    const refused = await h.run('master.blackout.toggle', { on: true }, op);
    expect(refused.status).toBe(403);
    expect(notices.at(-1)?.hits[0]?.outcome).toBe('refused');
    expect((await h.run('master.blackout.toggle', { on: true })).status).toBe(200);
    // Switching it off is never refused.
    expect((await h.run('master.blackout.toggle', { on: false }, op)).status).toBe(200);
  });

  it('writes one audit entry for a whole drag, with the furthest value', async () => {
    const { h, ids, prog } = await rig();
    for (const v of [0.85, 1, 0.9]) {
      await h.ok('programmer.setValues', { values: { [ids[0]]: { Dimmer: raw(v) } } }, prog);
    }
    const entries = async () =>
      (await h.get<AuditEntry[]>('/audit')).body.filter((e) => e.command === 'limit.hit');
    await vi.waitFor(async () => expect(await entries()).toHaveLength(1), 6000);
    const [entry] = await entries();
    expect(entry?.input).toMatchObject({ count: 1, hits: [{ asked: 1, allowed: 0.8 }] });
  }, 10_000);

  it('writes the entry of a drag that a shutdown cuts short', async () => {
    const { h, ids, prog } = await rig();
    await h.ok('programmer.setValues', { values: { [ids[0]]: { Dimmer: raw(1) } } }, prog);
    const { dataDir } = h.server.services;
    await h.server.close();
    const system = new SystemDb(dataDir);
    expect(system.audit.query({ command: 'limit.hit' })).toHaveLength(1);
    system.close();
  });

  it('filters the audit log by what limits did, and lists what admins did', async () => {
    const { h, ids, prog, op } = await rig();
    const set = (v: number, as?: { cookie: string }) =>
      h.ok(
        'programmer.setValues',
        { values: { [ids[0]]: { Dimmer: raw(v) }, [ids[1]]: { Dimmer: raw(v) } } },
        as,
      );
    await set(1, prog);
    await set(0.95);
    const log = async (limits: string) =>
      (await h.get<AuditEntry[]>(`/audit?limits=${limits}`)).body.map((e) => e.actor.kind);
    await vi.waitFor(async () => expect(await log('any')).toHaveLength(2), 6000);
    expect(await log('held')).toHaveLength(1);
    expect(await log('reported')).toEqual([]);
    expect(await log('override')).toHaveLength(1);

    const { body } = await h.get<LimitActivityPage>('/compliance/activity');
    expect(body.nextCursor).toBeNull();
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({
      command: 'programmer.setValues',
      via: 'ui',
      hits: [{ ruleName: 'House lights', asked: 0.95, allowed: 0.8, lights: 2 }],
    });
    const first = await h.get<LimitActivityPage>('/compliance/activity?limit=1');
    const cursor = first.body.nextCursor;
    expect(cursor).toBe(body.entries[0]?.id);
    const older = await h.get<LimitActivityPage>(`/compliance/activity?before=${cursor}`);
    expect(older.body).toEqual({ entries: [], nextCursor: null });
    for (const as of [prog, op]) {
      expect((await h.get('/compliance/activity', as.cookie)).status).toBe(403);
    }
    // Another show has its own list.
    const show = await h.ok<{ id: string }>('show.create', {
      name: 'Other',
      venueId: (await h.get<{ id: string }[]>('/venues')).body[0]?.id,
    });
    await h.ok('show.open', { showId: show.id });
    expect((await h.get<LimitActivityPage>('/compliance/activity')).body.entries).toEqual([]);
  }, 10_000);
});

describe('what is past a limit', () => {
  it('fixes only the given lines, each for its own limit', async () => {
    const { h, draft, ids, cue, compliance } = await rig(null);
    const both = {
      [ids[0]]: { Dimmer: raw(1), ColorAdd_R: raw(1) },
    };
    const one = await cue({ name: 'One', values: both });
    const two = await cue({ name: 'Two', values: both });
    await h.ok('limit.create', { rule: draft });
    const applyTo = { fixtureIds: [ids[0]] };
    await h.ok('limit.create', {
      rule: {
        name: 'Never red',
        mode: 'restrict',
        applyTo,
        attributes: 'Intensity',
        constraint: { kind: 'range', max: 0.6 },
      },
    });
    const items = await compliance();
    const inOne = items.filter((i) => i.where.kind === 'cue' && i.where.cueId === one.id);
    expect(inOne).toHaveLength(2);
    expect(items).toHaveLength(4);
    await h.ok('compliance.fix', { itemIds: [inOne[0]?.id, 'gone'] });
    const cueOf = async (id: string) =>
      (await compliance()).filter((i) => i.where.kind === 'cue' && i.where.cueId === id);
    expect(await cueOf(one.id)).toEqual([]);
    expect(await cueOf(two.id)).toHaveLength(2);
    expect(await h.ok('compliance.fix', { itemIds: [] })).toMatchObject({ cues: 0, presets: 0 });
  });

  it('lists it by place and fixes everything in one undo step', async () => {
    const { h, ids, list, cue, everyone, full, draft, compliance, prog } = await rig(null);
    const old = await cue({ name: 'Before', values: everyone(raw(1)) });
    const { preset } = await full(prog);
    const link = { Preset_Intensity: { kind: 'preset', presetId: preset.id } };
    const linked = await cue({ name: 'Linked', values: { [ids[0]]: link } });
    const preview = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/limits/preview',
      headers: { cookie: h.admin.cookie },
      payload: { rule: draft },
    });
    expect(preview.json()).toEqual({ stored: 5, live: 0, unchecked: 0, fixable: 5 });

    await h.ok('limit.create', { rule: draft });
    const items = await compliance();
    expect(items.map((i) => [i.where.kind, i.fixtureIds.length, i.high, i.allowed])).toEqual([
      ['preset', 2, 1, 0.8],
      ['cue', 2, 1, 0.8],
      ['cue', 1, 1, 0.8],
    ]);
    // The linked cue comes right with its preset and stays linked to it.
    expect(await h.ok('compliance.fix', {})).toMatchObject({ cues: 1, presets: 1 });
    expect(await compliance()).toEqual([]);
    const read = async (id: string) =>
      (await h.get<{ cues: CueRecord[] }>(`/cuelists/${list.id}`)).body.cues.find(
        (c) => c.id === id,
      )?.values as Record<string, unknown>;
    expect((await read(old.id))[ids[0]]).toEqual({ Dimmer: raw(0.8) });
    expect((await read(linked.id))[ids[0]]).toEqual(link);
    await h.ok('undo');
    expect(await compliance()).toHaveLength(3);
  });

  it('only reports in report mode, and says which effects it cannot check', async () => {
    const { ids, house, cue, compliance } = await rig({ mode: 'report' });
    const loud = await cue({ values: { [ids[0]]: { Dimmer: raw(1) } } });
    expect(loud.values[ids[0] as never]).toEqual({ Dimmer: raw(1) });
    // Nothing in this cue says what the effect swings around.
    await cue({ mode: 'blocked', effects: [swing(house, 0, 0.4, 'relative')] });
    const items = await compliance();
    expect(items.map((i) => [i.unchecked, i.fixable, i.effectName])).toEqual([
      [false, true, undefined],
      [true, false, 'Pulse'],
    ]);
  });
});

describe('API tokens and AI assistants', () => {
  it('follow their role: only Admin goes past a limit', async () => {
    const { h, ids, everyone, list } = await rig();
    for (const [role, expected] of [
      ['programmer', 0.8],
      ['admin', 1],
    ] as const) {
      const token = await createToken(h.server, h.admin.cookie, { name: role, role });
      const made = await h.ok<CueRecord>(
        'cue.create',
        { cuelistId: list.id, mode: 'tracking', values: everyone(raw(1)) },
        { token: token.secret } as never,
      );
      expect(made.values[ids[0] as never]).toEqual({ Dimmer: raw(expected) });
    }
  });

  it('tells an AI assistant what was limited and why', async () => {
    const rig = await mcpRig();
    const fixture = (await rig.h.fixtures()).find((f) => f.number === 101);
    await rig.h.ok('limit.create', {
      rule: {
        name: 'Front wash',
        mode: 'restrict',
        applyTo: { fixtureIds: [fixture?.id] },
        attributes: 'Intensity',
        constraint: { kind: 'range', max: 0.5 },
      },
    });
    const c = await mcpClient(rig, { role: 'programmer' }, 'helper');
    const result = await callTool(c, 'set_attribute', {
      attribute: 'intensity',
      percent: 90,
      targets: ['101'],
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toMatch(/set to 50% instead of 90% \(limit "Front wash"\)/);
  });
});

describe('colors, functions and presets only', () => {
  const rgbw = (r: number, g: number, b: number, w = 0) => ({
    ColorAdd_R: raw(r),
    ColorAdd_G: raw(g),
    ColorAdd_B: raw(b),
    ColorAdd_W: raw(w),
  });
  const RED = rgbw(1, 0, 0);
  const BLUE = rgbw(0, 0, 1);
  const onlyRed = {
    name: 'Cross stays red',
    attributes: 'Color',
    constraint: { kind: 'colors', allowed: [{ name: 'Red', hex: '#ff0000' }] },
  };
  type Values = Record<string, Record<string, AttributeValue>>;
  const colorRig = async (rule: object | null = onlyRed) => {
    const r = await rig(rule);
    const live = async () =>
      (await r.h.get<ProgrammerBuffer>('/programmer', r.prog.cookie)).body.values as Values;
    const color = (fixtureIds: string[], [red, g, b]: [number, number, number], as = r.prog) =>
      r.h.ok('programmer.setColor', { fixtureIds, color: { r: red, g, b } }, as);
    const record = (values: object, as = { cookie: r.h.admin.cookie }, number = 1) =>
      r.h.ok<{ preset: Preset }>(
        'preset.record',
        { category: 'All', number, name: 'Look', values: { byFixture: values } },
        as,
      );
    const all = (value: object) => Object.fromEntries(r.ids.map((id) => [id, value]));
    return { ...r, live, color, record, all };
  };

  it('leaves the color of those lights as it was, changes the others, and says so', async () => {
    const { ids, color, live, notices } = await colorRig();
    await color(ids, [1, 0, 0]);
    expect(notices).toEqual([]);
    await color(ids, [0, 0, 1]);
    const values = await live();
    expect(values[ids[0]]).toEqual(RED);
    expect(values[ids[2]]).toEqual(BLUE);
    expect(notices.at(-1)?.hits).toMatchObject([
      { outcome: 'kept', constraint: 'colors', fixtureId: ids[0], found: '#0000ff', only: ['Red'] },
      { outcome: 'kept', fixtureId: ids[1] },
    ]);
  });

  it('a first color that is not allowed leaves nothing behind', async () => {
    const { ids, color, live } = await colorRig();
    await color(ids, [0, 0, 1]);
    expect(Object.keys(await live())).toEqual([ids[2]]);
  });

  it('takes the rest of a preset', async () => {
    const { h, ids, prog, live, record, all } = await colorRig();
    const { preset } = await record(all({ ...BLUE, Dimmer: raw(0.4) }));
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: ids }, prog);
    const values = await live();
    expect(values[ids[0]]).toEqual({
      Preset_All: { kind: 'preset', presetId: preset.id, except: ['Color'] },
    });
    expect(values[ids[2]]).toEqual({ Preset_All: { kind: 'preset', presetId: preset.id } });
  });

  it('reads one channel in a cue together with what the cue tracks', async () => {
    const { ids, cue, notices } = await colorRig();
    const [a] = ids;
    await cue({ values: { [a]: RED } });
    const dimmer = await cue({ values: { [a]: { ColorAdd_G: raw(0.01) } } });
    expect(dimmer.values[a as never]).toEqual({ ColorAdd_G: raw(0.01) });
    expect(notices).toEqual([]);
    const pink = await cue({ values: { [a]: { ColorAdd_B: raw(1) } } });
    expect(pink.values).toEqual({});
    expect(notices.at(-1)?.hits).toMatchObject([{ outcome: 'kept', found: '#ff19ff' }]);
  });

  it('Fix sets the nearest allowed color; preview says how many it can', async () => {
    const { h, ids, list, cue, draft, compliance, all } = await colorRig(null);
    const old = await cue({ values: all(rgbw(0.5, 0, 0.1)) });
    const rule = { ...draft, ...onlyRed };
    const preview = await h.server.app.inject({
      method: 'POST',
      url: '/api/v1/limits/preview',
      headers: { cookie: h.admin.cookie },
      payload: { rule },
    });
    expect(preview.json()).toEqual({ stored: 2, live: 0, unchecked: 0, fixable: 2 });
    await h.ok('limit.create', { rule });
    expect(await compliance()).toMatchObject([
      { attribute: 'Color', constraint: 'colors', only: ['Red'], fixable: true },
    ]);
    await h.ok('compliance.fix', {});
    const fixed = (await h.get<{ cues: CueRecord[] }>(`/cuelists/${list.id}`)).body.cues.find(
      (c) => c.id === old.id,
    )?.values as unknown as Values;
    expect(fixed[ids[0]]).toEqual(rgbw(0.5, 0, 0));
    expect(fixed[ids[2]]).toEqual(rgbw(0.5, 0, 0.1));
    expect(await compliance()).toEqual([]);
  });

  it('presets only: typed values stay out, presets get in, an admin may type', async () => {
    const { h, ids, prog, live, record, all, compliance } = await colorRig({
      constraint: { kind: 'presetsOnly' },
    });
    const { preset } = await record(all({ Dimmer: raw(0.4) }), prog);
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: ids }, prog);
    const linked = { Preset_All: { kind: 'preset', presetId: preset.id } };
    await h.ok(
      'programmer.setAttribute',
      { fixtureIds: ids, attribute: 'Dimmer', value: raw(0.9) },
      prog,
    );
    const values = await live();
    expect(values[ids[0]]).toEqual(linked);
    expect(values[ids[2]]).toEqual({ Dimmer: raw(0.9) });
    expect(await compliance()).toEqual([]);
    await h.ok('programmer.setAttribute', {
      fixtureIds: [ids[0]],
      attribute: 'Dimmer',
      value: raw(0.9),
    });
    expect(await compliance()).toMatchObject([
      { constraint: 'presetsOnly', found: ['Dimmer'], fixable: false },
    ]);
  });

  it('an approved preset may exceed; an edit by someone else ends the approval', async () => {
    const { h, ids, prog, live, record, all, compliance } = await colorRig({
      approvedPresetsMayExceed: true,
    });
    const { preset } = await record(all({ Dimmer: raw(1) }));
    expect(await compliance()).toMatchObject([{ approvable: preset.id }]);
    expect((await h.run('preset.approve', { presetId: preset.id }, prog)).status).toBe(403);
    await h.ok('preset.approve', { presetId: preset.id });
    expect(await compliance()).toEqual([]);
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: ids }, prog);
    expect((await live())[ids[0]]).toEqual({
      Preset_All: { kind: 'preset', presetId: preset.id },
    });

    // A new name changes nothing it holds; a copy is not approved.
    const renamed = await h.ok<Preset>('preset.update', { presetId: preset.id, name: 'X' }, prog);
    expect(renamed.approved).toBeDefined();
    const copy = await h.ok<Preset>('preset.duplicate', { presetId: preset.id }, prog);
    expect(copy.approved).toBeUndefined();
    await h.ok('preset.delete', { presetId: copy.id }, prog);

    const values = { byFixture: { set: { [ids[2]]: { Dimmer: raw(0.5) } } } };
    const edited = await h.ok<Preset>('preset.update', { presetId: preset.id, values }, prog);
    expect(edited.approved).toBeUndefined();
    expect(edited.approvalLost).toMatchObject({ by: expect.any(String) as string });
    const { items, approvalsLost } = (await h.get<Compliance>('/compliance')).body;
    expect(approvalsLost).toMatchObject([{ presetId: preset.id, name: 'X' }]);
    expect(items.map((i) => i.where.kind).sort()).toEqual(['live', 'preset']);
    await h.ok('undo', {}, prog);
    expect((await h.get<Compliance>('/compliance')).body.items).toEqual([]);
  });

  it('an accepted value stays accepted until it goes further, and undoes', async () => {
    const { h, ids, cue, compliance } = await colorRig({});
    const admin = { cookie: h.admin.cookie };
    const old = await cue({ values: { [ids[0]]: { Dimmer: raw(0.9) } } }, admin);
    const [item] = await compliance();
    const itemId = item?.id;
    await h.ok('compliance.accept', { itemId, note: 'Christmas Eve' });
    expect(await compliance()).toMatchObject([{ accepted: { note: 'Christmas Eve' } }]);
    const set = (level: number) =>
      h.ok('cue.setValues', { cueId: old.id, fixtureIds: [ids[0]], set: { Dimmer: raw(level) } });
    await set(0.85);
    expect((await compliance())[0]?.accepted).toBeDefined();
    await set(1);
    expect((await compliance())[0]?.accepted).toBeUndefined();
    await set(0.9);
    await h.ok('compliance.unaccept', { itemId });
    expect((await compliance())[0]?.accepted).toBeUndefined();
    await h.ok('undo');
    expect((await compliance())[0]?.accepted).toBeDefined();
    expect((await h.run('compliance.accept', { itemId: 'gone' })).status).toBe(404);
  });
});

describe('effects on limited lights', () => {
  const chase = (fixtureIds: string[], ...colors: [number, number, number][]) => ({
    ...swing(fixtureIds, 0, 1),
    name: 'Chase',
    kind: 'color-chase',
    waveform: undefined,
    attributes: 'Color',
    colors: colors.map(([r, g, b]) => ({ r, g, b, whiteBoost: false })),
  });
  const RED: [number, number, number] = [1, 0, 0];
  const BLUE: [number, number, number] = [0, 0, 1];
  const onlyRed = {
    name: 'Only red',
    attributes: 'Color',
    constraint: { kind: 'colors', allowed: [{ name: 'Red', hex: '#ff0000' }] },
  };

  it('holds a relative effect in Live around what the running cue gives', async () => {
    const { h, ids, prog, list, cue, everyone } = await rig();
    await cue({ values: everyone(raw(0.7)) });
    await h.ok('cuelist.go', { cuelistId: list.id });
    const { effect } = await h.ok<{ effect: EffectInstance }>(
      'programmer.setEffect',
      { effect: swing(ids, 0, 0.4, 'relative') },
      prog,
    );
    // It would go 0.7 to 1.1 (offset 0, 0.2 either way: 0.5 to 0.9); 0.8 is the most.
    expect(effect.size).toBeCloseTo(0.3);
    expect(effect.offset).toBeCloseTo(-0.05);
  });

  it('lists a cue that lifts an effect of an earlier cue past the limit', async () => {
    const { house, cue, compliance } = await rig();
    const values = (level: number) =>
      Object.fromEntries(house.map((id) => [id, { Dimmer: raw(level) }]));
    await cue({ values: values(0.5), effects: [swing(house, 0, 0.4, 'relative')] });
    expect(await compliance()).toEqual([]);
    await cue({ name: 'Up', values: values(0.8) });
    const items = await compliance();
    expect(items).toMatchObject([
      { where: { name: 'Up' }, effectName: 'Pulse', fixable: false, unchecked: false },
    ]);
    expect(items[0]?.high).toBeCloseTo(1);
  });

  it('refuses a chase with a color that is not allowed, by hand and from a preset', async () => {
    const { h, ids, prog, cue, compliance } = await rig(onlyRed);
    const refused = await h.run('programmer.setEffect', { effect: chase(ids, RED, BLUE) }, prog);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.body)).toContain('Allowed: Red');
    await h.ok('programmer.setEffect', { effect: chase(ids, RED) }, prog);
    await h.ok('programmer.clear', {}, prog);

    // An admin is not held.
    await h.ok('programmer.setEffect', { effect: chase(ids, RED, BLUE) });
    const { preset } = await h.ok<{ preset: Preset }>('preset.recordFromOutput', {
      source: 'all',
      includeEffects: true,
      category: 'Effects',
      number: 1,
      name: 'Disco',
    });
    expect(preset.effects).toHaveLength(1);
    await h.ok('programmer.clear', {});
    const apply = await h.run(
      'programmer.applyPreset',
      { presetId: preset.id, fixtureIds: ids },
      prog,
    );
    expect(apply.status).toBe(403);

    // An admin may, and Fix makes the chase use the colors that are allowed.
    const made = await cue({ effects: [chase(ids, RED, BLUE)] }, { cookie: h.admin.cookie });
    expect(await compliance()).toMatchObject([
      {
        effectName: 'Chase',
        constraint: 'colors',
        found: ['#0000ff'],
        only: ['Red'],
        fixable: true,
      },
    ]);
    await h.ok('compliance.fix', { cueIds: [made.id], presetIds: [] });
    expect(await compliance()).toEqual([]);
  });

  it('never these colors: the light keeps its color and the message names the limit', async () => {
    const { h, house, prog, notices } = await rig({
      name: 'No red',
      attributes: 'Color',
      constraint: { kind: 'notColors', forbidden: [{ name: 'Red', hex: '#ff0000' }] },
    });
    const color = (r: number, g: number) => ({
      color: { r, g, b: 0, whiteBoost: false },
      fixtureIds: house,
    });
    await h.ok('programmer.setColor', color(0, 1), prog);
    await h.ok('programmer.setColor', color(1, 0), prog);
    const live = (await h.get<ProgrammerBuffer>('/programmer', prog.cookie)).body.values as never;
    expect(live[house[0] as never]).toMatchObject({ ColorAdd_R: raw(0), ColorAdd_G: raw(1) });
    expect(notices.at(-1)?.hits[0]).toMatchObject({
      outcome: 'kept',
      constraint: 'notColors',
      found: 'Red',
    });
  });
});
