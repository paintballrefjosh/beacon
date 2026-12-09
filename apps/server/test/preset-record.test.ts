import type { CueRecord, CuelistRecord, Preset, PresetCategory } from '@beacon/core';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createToken, disposeAll } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const raw = (value: number) => ({ kind: 'raw' as const, value });

/** An open show with three RGBW pars (Dimmer, R, G, B, W). */
async function rig() {
  const h = await harness();
  const fixtures = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  const ids = fixtures.map((f): string => f.id);
  return { h, ids };
}

const select = (h: Harness, fixtureIds: string[]) => h.ok('selection.set', { fixtureIds });
type Recorded = { preset: Preset; created: boolean };
const fromOutput = (h: Harness, body: Record<string, unknown>) =>
  h.ok<Recorded>('preset.recordFromOutput', body);

/** A cuelist with zero-fade cues (values, then extra cue fields), running its first cue. */
async function playing(
  h: Harness,
  name: string,
  cues: Record<string, unknown>[],
): Promise<{ list: CuelistRecord; cues: CueRecord[] }> {
  const made = await cuelist(h, name, cues);
  await h.ok('cuelist.go', { cuelistId: made.list.id });
  await sleep(120);
  return made;
}

async function cuelist(
  h: Harness,
  name: string,
  cues: Record<string, unknown>[],
  options: Record<string, unknown> = {},
  cueFields: Record<string, unknown>[] = [],
): Promise<{ list: CuelistRecord; cues: CueRecord[] }> {
  const list = await h.ok<CuelistRecord>('cuelist.create', { name, ...options });
  const made: CueRecord[] = [];
  for (const [i, values] of cues.entries()) {
    made.push(
      await h.ok<CueRecord>('cue.create', {
        cuelistId: list.id,
        timing: { fadeSec: 0 },
        values,
        ...cueFields[i],
      }),
    );
  }
  return { list, cues: made };
}

describe('preset.recordFromOutput', () => {
  it('records the intensity just set on a selected fixture (regression: no intensity values)', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    await sleep(80);
    const out = await fromOutput(h, { category: 'Intensity', source: 'selected' });
    expect(out.preset.values.byFixture).toEqual({ [ids[0] as string]: { Dimmer: raw(1) } });
  });

  it('keeps the intensity in an All preset (regression: All did not save intensity)', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 0.8 });
    await h.ok('programmer.setColor', { color: { r: 0, g: 1, b: 0 } });
    await sleep(80);
    const out = await fromOutput(h, { category: 'All', source: 'selected' });
    const values = out.preset.values.byFixture[ids[0] as never] as Record<string, unknown>;
    expect(values['Dimmer']).toEqual(raw(0.8));
    expect(values['ColorAdd_G']).toEqual(raw(1));
    expect(values['ColorAdd_R']).toEqual(raw(0));
  });

  it('records only the ticked value types', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 0.6 });
    await h.ok('programmer.setColor', { color: { r: 1, g: 0, b: 0 } });
    await sleep(80);
    const out = await fromOutput(h, {
      category: 'All',
      source: 'selected',
      families: ['Intensity'],
    });
    expect(out.preset.values.byFixture).toEqual({ [ids[0] as string]: { Dimmer: raw(0.6) } });
    const color = await fromOutput(h, { category: 'Color', source: 'selected' });
    expect(Object.keys(color.preset.values.byFixture[ids[0] as never] ?? {}).sort()).toEqual([
      'ColorAdd_B',
      'ColorAdd_G',
      'ColorAdd_R',
      'ColorAdd_W',
    ]);
  });

  it('records all fixtures, a fixture at zero included', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    await sleep(80);
    const out = await fromOutput(h, { category: 'Intensity', source: 'all' });
    expect(out.preset.values.byFixture).toEqual({
      [ids[0] as string]: { Dimmer: raw(1) },
      [ids[1] as string]: { Dimmer: raw(0) },
      [ids[2] as string]: { Dimmer: raw(0) },
    });
  });

  it('records the selected fixtures only, and needs a selection', async () => {
    const { h, ids } = await rig();
    await h.ok('selection.clear', {});
    expect((await h.run('preset.recordFromOutput', { category: 'Intensity' })).status).toBe(409);
    const out = await fromOutput(h, { category: 'Intensity', fixtureIds: [ids[1]] });
    expect(Object.keys(out.preset.values.byFixture)).toEqual([ids[1]]);
  });

  it('captures what a playing cue outputs with nothing in the Live layer', async () => {
    const { h, ids } = await rig();
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Main' });
    await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      timing: { fadeSec: 0 },
      values: { [ids[0] as string]: { Dimmer: raw(0.7), ColorAdd_R: raw(1) } },
    });
    await h.ok('cuelist.go', { cuelistId: list.id });
    await sleep(120);
    const out = await fromOutput(h, { category: 'All', source: 'selected', fixtureIds: [ids[0]] });
    const values = out.preset.values.byFixture[ids[0] as never] as Record<string, unknown>;
    expect(values['Dimmer']).toEqual(raw(0.7));
    expect(values['ColorAdd_R']).toEqual(raw(1));
  });

  it('records the level before the grand master (100 at GM 50 records 100)', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 1 });
    await h.ok('master.grand.set', { level: 0.5 });
    await sleep(120);
    const live = (h.server.services.engine.getSlotValues()?.values ?? [])[0];
    expect(live).toBeCloseTo(0.5, 2);
    const out = await fromOutput(h, { category: 'Intensity', source: 'selected' });
    expect(out.preset.values.byFixture[ids[0] as never]).toEqual({ Dimmer: raw(1) });
  });

  it('records the level of a cue before the grand master and a cuelist master', async () => {
    const { h, ids } = await rig();
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Main' });
    await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      timing: { fadeSec: 0 },
      values: { [ids[0] as string]: { Dimmer: raw(1) } },
    });
    await h.ok('cuelist.go', { cuelistId: list.id });
    await h.ok('cuelist.setMaster', { cuelistId: list.id, level: 0.5 });
    await h.ok('master.grand.set', { level: 0.5 });
    await sleep(120);
    const live = (h.server.services.engine.getSlotValues()?.values ?? [])[0];
    expect(live).toBeCloseTo(0.25, 2);
    const out = await fromOutput(h, {
      category: 'Intensity',
      source: 'selected',
      fixtureIds: [ids[0]],
    });
    expect(out.preset.values.byFixture[ids[0] as never]).toEqual({ Dimmer: raw(1) });
  });

  it('records exactly with two overlapping cuelists at different masters', async () => {
    const { h, ids } = await rig();
    const [a, b] = ids as [string, string];
    const main = await playing(h, 'Main', [{ [a]: { Dimmer: raw(0.9) } }]);
    const over = await playing(h, 'Over', [
      { [a]: { Dimmer: raw(0.4) }, [b]: { Dimmer: raw(0.6) } },
    ]);
    await h.ok('cuelist.setMaster', { cuelistId: main.list.id, level: 0.2 });
    await h.ok('cuelist.setMaster', { cuelistId: over.list.id, level: 0.7 });
    await sleep(80);
    const out = await fromOutput(h, { category: 'Intensity', fixtureIds: [a, b] });
    // Merged with every cuelist master at full: the highest level takes the shared fixture.
    expect(out.preset.values.byFixture).toEqual({
      [a]: { Dimmer: raw(0.9) },
      [b]: { Dimmer: raw(0.6) },
    });
  });

  it('records exactly with the Grand Master at 0, a cuelist master at 0 and in Blackout', async () => {
    const { h, ids } = await rig();
    const [a, b, c] = ids as [string, string, string];
    const main = await playing(h, 'Main', [{ [a]: { Dimmer: raw(0.55) } }]);
    await h.ok('cuelist.setMaster', { cuelistId: main.list.id, level: 0 });
    await h.ok('master.grand.set', { level: 0 });
    await h.ok('master.blackout.toggle', { on: true });
    await select(h, [b]);
    await h.ok('programmer.setIntensity', { level: 0.4 });
    await sleep(80);
    const out = await fromOutput(h, { category: 'Intensity', fixtureIds: [a, b, c] });
    expect(out.preset.values.byFixture).toEqual({
      [a]: { Dimmer: raw(0.55) },
      [b]: { Dimmer: raw(0.4) },
      [c]: { Dimmer: raw(0) },
    });
  });

  it('records parked values over the cue and the Live layer', async () => {
    const { h, ids } = await rig();
    const [a] = ids as [string];
    await playing(h, 'Main', [{ [a]: { Dimmer: raw(0.9) } }]);
    await select(h, [a]);
    await h.ok('programmer.setIntensity', { level: 0.5 });
    await h.ok('fixture.park', { fixtureIds: [a], values: { Dimmer: raw(0.15) } });
    await h.ok('master.grand.set', { level: 0 });
    await sleep(80);
    const out = await fromOutput(h, { category: 'Intensity', source: 'selected' });
    expect(out.preset.values.byFixture).toEqual({ [a]: { Dimmer: raw(0.15) } });
  });

  it('stores per profile with global and overwrites a slot with its number', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 0.5 });
    await sleep(80);
    const first = await fromOutput(h, { category: 'Intensity', global: true, number: 7 });
    expect(first.preset.values.byFixture).toEqual({});
    expect(Object.values(first.preset.values.byProfile)).toEqual([{ Dimmer: raw(0.5) }]);
    await h.ok('programmer.setIntensity', { level: 0.9 });
    await sleep(80);
    const again = await fromOutput(h, { category: 'Intensity', global: true, number: 7 });
    expect(again.created).toBe(false);
    expect(Object.values(again.preset.values.byProfile)).toEqual([{ Dimmer: raw(0.9) }]);
  });

  it('is available to programmers and refused to operators', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    const res = await h.run(
      'preset.recordFromOutput',
      { category: 'Intensity', fixtureIds: [ids[0]] },
      { cookie: h.operator.cookie },
    );
    expect(res.status).toBe(403);
  });
});

describe('preset.recordFromOutput from a cue', () => {
  const tracking = { mode: 'tracking' };

  it('records what the cue sets and what it tracks from several cues back, not running', async () => {
    const { h, ids } = await rig();
    const [a, b, c] = ids as [string, string, string];
    const { cues } = await cuelist(
      h,
      'Worship Set',
      [
        { [a]: { Dimmer: raw(0.8), ColorAdd_R: raw(1) } },
        { [b]: { Dimmer: raw(0.3) } },
        { [b]: { ColorAdd_G: raw(0.5) } },
        { [a]: { ColorAdd_R: raw(0.2) } },
        { [c]: { Dimmer: raw(1) } },
      ],
      {},
      [{}, tracking, tracking, tracking, tracking],
    );
    // Live, parked values and masters have no part in a cue's values.
    await select(h, [a]);
    await h.ok('programmer.setIntensity', { level: 0.11 });
    await h.ok('fixture.park', { fixtureIds: [b], values: { Dimmer: raw(0.99) } });
    await h.ok('master.grand.set', { level: 0 });

    const out = await fromOutput(h, { category: 'All', source: 'all', cueId: cues[3]?.id });
    expect(out.preset.values.byFixture).toEqual({
      [a]: { Dimmer: raw(0.8), ColorAdd_R: raw(0.2) },
      [b]: { Dimmer: raw(0.3), ColorAdd_G: raw(0.5) },
    });
    // Only the ticked types of the chosen fixtures.
    const dim = await fromOutput(h, {
      category: 'Intensity',
      fixtureIds: [b, c],
      cueId: cues[3]?.id,
    });
    expect(dim.preset.values.byFixture).toEqual({ [b]: { Dimmer: raw(0.3) } });
  });

  it('reads the cue it is given while another cue is running', async () => {
    const { h, ids } = await rig();
    const [a] = ids as [string];
    const { cues } = await playing(h, 'Main', [
      { [a]: { Dimmer: raw(0.25) } },
      { [a]: { Dimmer: raw(0.75) } },
    ]);
    const out = await fromOutput(h, {
      category: 'Intensity',
      fixtureIds: [a],
      cueId: cues[1]?.id,
    });
    expect(out.preset.values.byFixture).toEqual({ [a]: { Dimmer: raw(0.75) } });
  });

  it('stops tracking at a blocked cue and leaves released fixtures out', async () => {
    const { h, ids } = await rig();
    const [a, b] = ids as [string, string];
    const { cues } = await cuelist(
      h,
      'Main',
      [{ [a]: { Dimmer: raw(0.8) } }, { [b]: { Dimmer: raw(0.3) } }, {}],
      { unrecordedFixtures: 'release' },
      [{}, { mode: 'blocked' }, tracking],
    );
    const out = await fromOutput(h, {
      category: 'Intensity',
      source: 'all',
      cueId: cues[2]?.id,
    });
    expect(out.preset.values.byFixture).toEqual({ [b]: { Dimmer: raw(0.3) } });
    const none = await h.run('preset.recordFromOutput', {
      category: 'Intensity',
      fixtureIds: [a],
      cueId: cues[2]?.id,
    });
    expect(none.status).toBe(409);
  });

  it('keeps the values a holding cuelist carries into a blocked cue', async () => {
    const { h, ids } = await rig();
    const [a, b] = ids as [string, string];
    const { cues } = await cuelist(
      h,
      'Main',
      [{ [a]: { Dimmer: raw(0.8) } }, { [b]: { Dimmer: raw(0.3) } }],
      { unrecordedFixtures: 'hold' },
    );
    const out = await fromOutput(h, {
      category: 'Intensity',
      source: 'all',
      cueId: cues[1]?.id,
    });
    expect(out.preset.values.byFixture).toEqual({
      [a]: { Dimmer: raw(0.8) },
      [b]: { Dimmer: raw(0.3) },
    });
  });

  it('resolves preset references and colors to what the cue puts out', async () => {
    const { h, ids } = await rig();
    const [a, b] = ids as [string, string];
    const warm = await h.ok<Recorded>('preset.record', {
      category: 'Color',
      values: { byFixture: { [a]: { ColorAdd_R: raw(1), ColorAdd_G: raw(0.4) } } },
    });
    const { cues } = await cuelist(
      h,
      'Main',
      [
        {
          [a]: { Preset_Color: { kind: 'preset', presetId: warm.preset.id } },
          [b]: { Color: { kind: 'color', color: { r: 0, g: 0, b: 1 } } },
        },
        {},
      ],
      {},
      [{}, tracking],
    );
    const out = await fromOutput(h, { category: 'Color', source: 'all', cueId: cues[1]?.id });
    const byFixture = out.preset.values.byFixture as Record<string, Record<string, unknown>>;
    expect(byFixture[a]).toEqual({ ColorAdd_R: raw(1), ColorAdd_G: raw(0.4) });
    expect(byFixture[b]?.['ColorAdd_B']).toEqual(raw(1));
    expect(byFixture[b]?.['ColorAdd_R']).toEqual(raw(0));
    expect(Object.keys(byFixture)).toEqual([a, b]);
  });

  it('stores the effects the cue runs only when asked, not the Live ones', async () => {
    const { h, ids } = await rig();
    const [a] = ids as [string];
    const wave = (id: string, name: string) => ({
      id,
      name,
      targets: { fixtureIds: [a] },
      kind: 'waveform',
      attributes: ['Dimmer'],
      waveform: 'sine',
      rate: { mode: 'hz', hz: 1 },
      size: 0.5,
    });
    const own = randomUUID();
    const live = randomUUID();
    const { cues } = await cuelist(h, 'Main', [{ [a]: { Dimmer: raw(0.5) } }, {}], {}, [
      { effects: [wave(own, 'Cue wave')] },
      tracking,
    ]);
    await h.ok('programmer.setEffect', { effect: wave(live, 'Live wave') });
    const body = { category: 'Intensity', fixtureIds: [a], cueId: cues[1]?.id };
    expect((await fromOutput(h, body)).preset.effects).toBeUndefined();
    const fx = await fromOutput(h, { ...body, includeEffects: true });
    expect(fx.preset.effects?.map((e) => [e.id, e.name])).toEqual([[own, 'Cue wave']]);
  });

  it('needs a cue that exists and the permission to record', async () => {
    const { h, ids } = await rig();
    const { cues } = await cuelist(h, 'Main', [{ [ids[0] as string]: { Dimmer: raw(1) } }]);
    const body = { category: 'Intensity', source: 'all', cueId: cues[0]?.id };
    expect(
      (await h.run('preset.recordFromOutput', body, { cookie: h.operator.cookie })).status,
    ).toBe(403);
    expect((await h.run('preset.recordFromOutput', { ...body, cueId: randomUUID() })).status).toBe(
      404,
    );
  });
});

describe('preset categories', () => {
  const list = (h: Harness) => h.get<PresetCategory[]>('/preset-categories').then((r) => r.body);

  it('starts with the six built-in categories', async () => {
    const { h } = await rig();
    const categories = await list(h);
    expect(categories.map((c) => c.id)).toEqual([
      'Intensity',
      'Position',
      'Color',
      'Beam',
      'All',
      'Effects',
    ]);
    expect(categories.find((c) => c.id === 'All')?.families).toEqual([
      'Intensity',
      'Color',
      'Position',
      'Beam',
      'Other',
    ]);
  });

  it('creates, renames, reorders and records into a custom category', async () => {
    const { h, ids } = await rig();
    const made = await h.ok<PresetCategory>('presetCategory.create', {
      name: 'Looks',
      families: ['Intensity', 'Color'],
    });
    expect(made.order).toBe(6);
    const renamed = await h.ok<PresetCategory>('presetCategory.update', {
      categoryId: made.id,
      name: 'Worship Looks',
      families: ['Color', 'Intensity', 'Position'],
    });
    expect(renamed.families).toEqual(['Intensity', 'Color', 'Position']);
    const order = [made.id, 'Intensity', 'Position', 'Color', 'Beam', 'All', 'Effects'];
    await h.ok('presetCategory.reorder', { categoryIds: order });
    expect((await list(h)).map((c) => c.id)).toEqual(order);

    await select(h, [ids[0] as string]);
    await h.ok('programmer.setIntensity', { level: 0.5 });
    await h.ok('programmer.setColor', { color: { r: 1, g: 0, b: 0 } });
    await sleep(80);
    const rec = await fromOutput(h, { category: made.id, source: 'selected' });
    expect(rec.preset.category).toBe(made.id);
    expect(rec.preset.scope).toBe('show');
    expect(rec.preset.name).toBe('Worship Looks 1');
    const keys = Object.keys(rec.preset.values.byFixture[ids[0] as never] ?? {});
    expect(keys).toContain('Dimmer');
    expect(keys).toContain('ColorAdd_R');
    expect(keys).not.toContain('Pan');
    // It applies by reference under a key the programmer accepts.
    await h.ok('programmer.clear', {});
    await h.ok('programmer.applyPreset', { presetId: rec.preset.id, fixtureIds: [ids[0]] });
    const buffer = (await h.get<{ values: Record<string, Record<string, unknown>> }>('/programmer'))
      .body;
    expect(Object.keys(buffer.values[ids[0] as string] ?? {})).toEqual([`Preset_${made.id}`]);
  });

  it('keeps venue presets to the built-in categories', async () => {
    const { h } = await rig();
    const made = await h.ok<PresetCategory>('presetCategory.create', {
      name: 'Looks',
      families: ['Intensity'],
    });
    const res = await h.run('preset.record', { category: made.id, scope: 'venue' });
    expect(res.status).toBe(400);
    expect((await h.run('preset.record', { category: 'Nope' })).status).toBe(404);
  });

  it('deletes an empty category, and moves the presets of a used one', async () => {
    const { h, ids } = await rig();
    const empty = await h.ok<PresetCategory>('presetCategory.create', {
      name: 'Scratch',
      families: ['Beam'],
    });
    await h.ok('presetCategory.delete', { categoryId: empty.id });
    expect((await list(h)).some((c) => c.id === empty.id)).toBe(false);

    const used = await h.ok<PresetCategory>('presetCategory.create', {
      name: 'Used',
      families: ['Intensity'],
    });
    const a = await h.ok<Recorded>('preset.record', {
      category: used.id,
      number: 1,
      values: { byFixture: { [ids[0] as string]: { Dimmer: raw(1) } } },
    });
    await h.ok('preset.record', {
      category: 'Intensity',
      number: 1,
      values: { byFixture: { [ids[1] as string]: { Dimmer: raw(0.5) } } },
    });
    expect((await h.run('presetCategory.delete', { categoryId: used.id })).status).toBe(409);
    const out = await h.ok<{ moved: number }>('presetCategory.delete', {
      categoryId: used.id,
      moveTo: 'Intensity',
    });
    expect(out.moved).toBe(1);
    const moved = (await h.get<Preset>(`/presets/${a.preset.id}`)).body;
    expect(moved.category).toBe('Intensity');
    expect(moved.number).toBe(2);
    // One undo brings the category and the preset back.
    await h.ok('undo', {});
    expect((await list(h)).some((c) => c.id === used.id)).toBe(true);
    expect((await h.get<Preset>(`/presets/${a.preset.id}`)).body.category).toBe(used.id);
  });

  it('only the admin role manages categories; programmers still record', async () => {
    const { h, ids } = await rig();
    const programmer = await createToken(h.server, h.admin.cookie, { role: 'programmer' });
    const body = { name: 'Looks', families: ['Intensity'] };
    expect((await h.run('presetCategory.create', body, { token: programmer.secret })).status).toBe(
      403,
    );
    expect((await h.run('presetCategory.create', body, { cookie: h.operator.cookie })).status).toBe(
      403,
    );
    const rec = await h.run(
      'preset.record',
      { category: 'Intensity', values: { byFixture: { [ids[0] as string]: { Dimmer: raw(1) } } } },
      { token: programmer.secret },
    );
    expect(rec.status).toBe(200);
  });

  it('rejects an empty family list and a partial reorder', async () => {
    const { h } = await rig();
    expect((await h.run('presetCategory.create', { name: 'X', families: [] })).status).toBe(400);
    expect((await h.run('presetCategory.reorder', { categoryIds: ['All'] })).status).toBe(400);
  });
});

describe('preset duplicate and update', () => {
  it('duplicates into the next free number and renames', async () => {
    const { h, ids } = await rig();
    const a = await h.ok<Recorded>('preset.record', {
      category: 'Intensity',
      number: 1,
      name: 'Full',
      values: { byFixture: { [ids[0] as string]: { Dimmer: raw(1) } } },
    });
    const copy = await h.ok<Preset>('preset.duplicate', { presetId: a.preset.id });
    expect(copy.number).toBe(2);
    expect(copy.name).toBe('Full copy');
    expect(copy.values).toEqual(a.preset.values);
    const renamed = await h.ok<Preset>('preset.update', { presetId: copy.id, name: 'Half' });
    expect(renamed.name).toBe('Half');
  });
});
