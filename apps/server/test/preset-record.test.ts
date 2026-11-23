import type { CueRecord, CuelistRecord, Preset, PresetCategory } from '@beacon/core';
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

  it('refuses to read an intensity under a master at zero unless a cue gives the level', async () => {
    const { h, ids } = await rig();
    await select(h, [ids[0] as string]);
    await h.ok('master.grand.set', { level: 0 });
    await sleep(80);
    // The Live layer's own level is known, so it still records.
    await h.ok('programmer.setIntensity', { level: 0.4 });
    await sleep(80);
    const live = await fromOutput(h, { category: 'Intensity', source: 'selected' });
    expect(live.preset.values.byFixture[ids[0] as never]).toEqual({ Dimmer: raw(0.4) });
    // Nothing known for the other fixtures: conflict instead of a silent zero.
    const res = await h.run('preset.recordFromOutput', {
      category: 'Intensity',
      source: 'selected',
      fixtureIds: [ids[1]],
    });
    expect(res.status).toBe(409);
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

describe('preset categories', () => {
  const list = (h: Harness) => h.get<PresetCategory[]>('/preset-categories').then((r) => r.body);

  it('starts with the five built-in categories', async () => {
    const { h } = await rig();
    const categories = await list(h);
    expect(categories.map((c) => c.id)).toEqual(['Intensity', 'Position', 'Color', 'Beam', 'All']);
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
    expect(made.order).toBe(5);
    const renamed = await h.ok<PresetCategory>('presetCategory.update', {
      categoryId: made.id,
      name: 'Worship Looks',
      families: ['Color', 'Intensity', 'Position'],
    });
    expect(renamed.families).toEqual(['Intensity', 'Color', 'Position']);
    const order = [made.id, 'Intensity', 'Position', 'Color', 'Beam', 'All'];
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
