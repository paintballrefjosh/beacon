import type {
  AttributeValue,
  AuditEntry,
  Compliance,
  CueRecord,
  CuelistRecord,
  EffectInstance,
  LimitNotice,
  LimitRule,
  Limits,
  Preset,
  ProgrammerBuffer,
} from '@beacon/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
});

describe('what is past a limit', () => {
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
    expect(preview.json()).toEqual({ stored: 5, live: 0, unchecked: 0 });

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
    await cue({ effects: [swing(house, 0, 0.4, 'relative')] });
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
