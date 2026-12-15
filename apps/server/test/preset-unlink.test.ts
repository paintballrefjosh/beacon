import type {
  AttributeValue,
  AttributeValues,
  CueRecord,
  CuelistRecord,
  EffectInstance,
  Preset,
  PresetUnlinked,
  ProgrammerBuffer,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeAll } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';

afterEach(disposeAll);

const raw = (value: number): AttributeValue => ({ kind: 'raw', value });
const WARM = { ColorAdd_R: raw(1), ColorAdd_G: raw(0.6), ColorAdd_B: raw(0.2), ColorAdd_W: raw(0) };
const BLUE = { ColorAdd_R: raw(0), ColorAdd_G: raw(0), ColorAdd_B: raw(1), ColorAdd_W: raw(0) };

type EditResult = { cue: CueRecord; unlinked?: PresetUnlinked[] };

async function rig(values: AttributeValues = WARM, category = 'Color') {
  const h = await harness();
  const pars = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  const ids = pars.map((f) => f.id as string) as [string, string, string];
  const record = (v: AttributeValues) =>
    h.ok<{ preset: Preset }>('preset.record', {
      category,
      number: 1,
      name: 'Warm',
      values: { byFixture: Object.fromEntries(ids.map((id) => [id, v])) },
    });
  const { preset } = await record(values);
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Main' });
  const link = { [`Preset_${category}`]: { kind: 'preset', presetId: preset.id } };
  const cue = (extra: object) =>
    h.ok<CueRecord>('cue.create', { cuelistId: list.id, mode: 'tracking', ...extra });
  const set = (cueId: string, fixtureIds: string[], values: object) =>
    h.ok<EditResult>('cue.setValues', { cueId, fixtureIds, set: values });
  /** What a cue puts out for a fixture, by attribute. */
  const shown = async (cueId: string, fixtureId: string) => {
    const state = (
      await h.get<{ slotValues: Record<string, number>; effects: { effect: EffectInstance }[] }>(
        `/cuelists/${list.id}/cues/${cueId}/state`,
      )
    ).body;
    const of = (name: string) => state.slotValues[`${fixtureId}/${name}`];
    return { r: of('ColorAdd_R'), g: of('ColorAdd_G'), b: of('ColorAdd_B'), dim: of('Dimmer') };
  };
  return { h, ids, preset, record, list, link, cue, set, shown };
}

const linkAll = (ids: readonly string[], link: object) =>
  Object.fromEntries(ids.map((id) => [id, link]));

describe('changing a value a preset gives', () => {
  it('keeps the look, unlinks that fixture from this cue on, and says so once', async () => {
    const { ids, record, link, cue, set, shown } = await rig();
    const [a, b] = ids;
    const one = await cue({ number: '1', values: linkAll(ids, link) });
    const two = await cue({ number: '2' });
    const three = await cue({ number: '3' });

    const edit = await set(two.id, [a], { ColorAdd_R: raw(0.5) });
    expect(edit.unlinked).toEqual([
      { presetId: expect.any(String) as string, name: 'Warm', families: ['Color'], fixtures: 1 },
    ]);
    expect((await set(two.id, [a], { ColorAdd_R: raw(0.4) })).unlinked).toBeUndefined();
    expect(await shown(two.id, a)).toMatchObject({ r: 0.4, g: 0.6, b: 0.2 });

    // The preset changes: the earlier cue and the other light follow it, the changed one does not.
    await record(BLUE);
    expect(await shown(one.id, a)).toMatchObject({ r: 0, g: 0, b: 1 });
    expect(await shown(three.id, b)).toMatchObject({ r: 0, g: 0, b: 1 });
    expect(await shown(two.id, a)).toMatchObject({ r: 0.4, g: 0.6, b: 0.2 });
    expect(await shown(three.id, a)).toMatchObject({ r: 0.4, g: 0.6, b: 0.2 });
  });

  it('a preset applied in a later cue wins over the change', async () => {
    const { ids, link, cue, set, shown } = await rig();
    const [a] = ids;
    const one = await cue({ number: '1', values: linkAll(ids, link) });
    const two = await cue({ number: '2', values: linkAll(ids, link) });
    await set(one.id, [a], { ColorAdd_R: raw(0.1) });
    expect(await shown(one.id, a)).toMatchObject({ r: 0.1, g: 0.6 });
    expect(await shown(two.id, a)).toMatchObject({ r: 1, g: 0.6 });
  });

  it('other kinds of value stay linked by default, and unlink with the whole preset', async () => {
    for (const mode of ['type', 'preset'] as const) {
      const { h, ids, record, link, cue, set, shown } = await rig(
        { ...WARM, Dimmer: raw(0.8) },
        'All',
      );
      await h.ok('settings.update', { 'presets.unlink': mode });
      const [a] = ids;
      const one = await cue({ number: '1', values: linkAll(ids, link) });
      const edit = await set(one.id, [a], { ColorAdd_R: raw(0.5) });
      expect(edit.unlinked?.[0]?.families).toEqual(
        mode === 'type' ? ['Color'] : ['Intensity', 'Color'],
      );
      await record({ ...BLUE, Dimmer: raw(0.3) });
      expect(await shown(one.id, a)).toEqual({
        r: 0.5,
        g: 0.6,
        b: 0.2,
        dim: mode === 'type' ? 0.3 : 0.8,
      });
      await disposeAll();
    }
  });

  it('unlinks in Live too, and applying the preset again links it again', async () => {
    const { h, ids, preset, record } = await rig();
    const [a] = ids;
    const buffer = async () => (await h.get<ProgrammerBuffer>('/programmer')).body.values;
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: [a] });
    const edit = await h.ok<{ unlinked?: PresetUnlinked[] }>('programmer.setAttribute', {
      fixtureIds: [a],
      attribute: 'ColorAdd_R',
      value: raw(0.5),
    });
    expect(edit.unlinked?.[0]).toMatchObject({ name: 'Warm', fixtures: 1 });
    await record(BLUE);
    expect((await buffer())[a as never]).toEqual({ ...WARM, ColorAdd_R: raw(0.5) });
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: [a] });
    expect((await buffer())[a as never]).toEqual({
      Preset_Color: { kind: 'preset', presetId: preset.id },
    });
  });

  it('with the whole preset, its effect is copied for every light it runs on', async () => {
    const wave = {
      id: '01a1ec2e-9b93-74c4-a4e2-d5f683e26927',
      name: 'Wave',
      targets: {},
      kind: 'waveform',
      attributes: ['Dimmer'],
      waveform: 'sine',
      rate: { mode: 'hz', hz: 1 },
      size: 0.5,
    };
    const { h, ids, list, cue, set } = await rig();
    const source = await cue({
      number: '9',
      mode: 'blocked',
      values: Object.fromEntries(ids.map((id) => [id, WARM])),
      effects: [{ ...wave, targets: { fixtureIds: ids } }],
    });
    const { preset } = await h.ok<{ preset: Preset }>('preset.recordFromOutput', {
      category: 'All',
      name: 'Warm wave',
      cueId: source.id,
      source: 'all',
      families: ['Color', 'Effects'],
    });
    const link = { Preset_All: { kind: 'preset', presetId: preset.id } };
    await h.ok('settings.update', { 'presets.unlink': 'preset' });
    const one = await cue({ number: '1', values: linkAll(ids, link) });
    const two = await cue({ number: '2' });
    const again = await cue({ number: '3', values: linkAll(ids, link) });
    const { cue: edited } = await set(two.id, [ids[0]], { ColorAdd_R: raw(0.5) });
    expect(edited.effects).toHaveLength(1);
    expect(edited.effects[0]).toMatchObject({
      name: 'Wave',
      unlinkedFrom: preset.id,
      targets: { fixtureIds: ids },
    });
    const running = async (cueId: string) =>
      (
        await h.get<{ effects: { presetId?: string }[] }>(
          `/cuelists/${list.id}/cues/${cueId}/state`,
        )
      ).body.effects.map((e) => e.presetId ?? 'own');
    expect(await running(one.id)).toEqual([preset.id]);
    expect(await running(two.id)).toEqual(['own']);
    // Applied again in cue 3, the preset's own effect takes over from the copy.
    expect(await running(again.id)).toEqual([preset.id]);
  });
});

describe('editing an effect that plays in a cue', () => {
  const FX = '01a1ec2e-9b93-74c4-a4e2-d5f683e26927';
  const wave = (fixtureIds: string[], size = 0.5) => ({
    id: FX,
    name: 'Wave',
    targets: { fixtureIds },
    kind: 'waveform',
    attributes: ['Dimmer'],
    waveform: 'sine',
    rate: { mode: 'hz', hz: 1 },
    size,
  });
  async function fxRig() {
    const r = await rig();
    /** The effects a cue plays, as [size, fixtures, preset or own]. */
    const plays = async (cueId: string) =>
      (
        await r.h.get<{ effects: { effect: EffectInstance; presetId?: string }[] }>(
          `/cuelists/${r.list.id}/cues/${cueId}/state`,
        )
      ).body.effects.map((e) => [
        e.effect.size,
        (e.effect.targets.fixtureIds ?? []).map((id) => r.ids.indexOf(id)),
        e.presetId ? 'preset' : 'own',
      ]);
    return { ...r, plays };
  }
  type SetEffect = { cue: CueRecord; effect: EffectInstance; unlinked?: PresetUnlinked[] };

  it('changes a tracked effect from this cue on, and can split off some of its lights', async () => {
    const { h, ids, cue, plays } = await fxRig();
    const one = await cue({ number: '1', effects: [wave(ids)] });
    const two = await cue({ number: '2' });
    const three = await cue({ number: '3' });
    await h.ok('cue.setEffect', { cueId: two.id, effect: wave(ids, 0.9) });
    expect(await plays(one.id)).toEqual([[0.5, [0, 1, 2], 'own']]);
    expect(await plays(two.id)).toEqual([[0.9, [0, 1, 2], 'own']]);
    expect(await plays(three.id)).toEqual([[0.9, [0, 1, 2], 'own']]);

    await h.ok('cue.setEffect', {
      cueId: three.id,
      effect: wave(ids, 0.1),
      fixtureIds: [ids[1]],
    });
    expect(await plays(two.id)).toEqual([[0.9, [0, 1, 2], 'own']]);
    expect(await plays(three.id)).toEqual([
      [0.9, [0, 2], 'own'],
      [0.1, [1], 'own'],
    ]);
    await h.ok('undo');
    expect(await plays(three.id)).toEqual([[0.9, [0, 1, 2], 'own']]);
  });

  it('stops a tracked effect from this cue on, or takes some lights out of it', async () => {
    const { h, ids, cue, plays } = await fxRig();
    const one = await cue({ number: '1', effects: [wave(ids)] });
    const two = await cue({ number: '2' });
    const three = await cue({ number: '3' });
    await h.ok('cue.removeEffect', { cueId: two.id, effectId: FX, fixtureIds: [ids[0]] });
    await h.ok('cue.removeEffect', { cueId: three.id, effectId: FX });
    expect(await plays(one.id)).toEqual([[0.5, [0, 1, 2], 'own']]);
    expect(await plays(two.id)).toEqual([[0.5, [1, 2], 'own']]);
    expect(await plays(three.id)).toEqual([]);
    expect((await h.run('cue.removeEffect', { cueId: three.id, effectId: FX })).status).toBe(404);
  });

  it('adds one, but not on top of an effect that drives the same', async () => {
    const { h, ids, cue, plays } = await fxRig();
    const one = await cue({ number: '1' });
    await h.ok('cue.setEffect', { cueId: one.id, effect: wave([ids[0]]) });
    expect(await plays(one.id)).toEqual([[0.5, [0], 'own']]);
    const second = { ...wave(ids), id: '01a1ec2e-9b93-74c4-a4e2-d5f683e26928' };
    expect((await h.run('cue.setEffect', { cueId: one.id, effect: second })).status).toBe(409);
    const none = { ...second, targets: {} };
    expect((await h.run('cue.setEffect', { cueId: one.id, effect: none })).status).toBe(409);
  });

  /** An FX preset with the wave, on a new cue 1, tracked into cue 2. */
  async function presetRig() {
    const r = await fxRig();
    const source = await r.cue({
      number: '9',
      mode: 'blocked',
      values: Object.fromEntries(r.ids.map((id) => [id, WARM])),
      effects: [wave(r.ids)],
    });
    const { preset } = await r.h.ok<{ preset: Preset }>('preset.recordFromOutput', {
      category: 'All',
      name: 'Warm wave',
      cueId: source.id,
      source: 'all',
      families: ['Color', 'Effects'],
    });
    const link = { Preset_All: { kind: 'preset', presetId: preset.id } };
    const one = await r.cue({ number: '1', values: linkAll(r.ids, link) });
    const two = await r.cue({ number: '2' });
    const fxId = `${preset.id}:${preset.effects?.[0]?.id ?? ''}`;
    return { ...r, preset, one, two, fxId };
  }

  it("makes a preset's effect the cue's own, keeping the preset's values linked", async () => {
    const { h, ids, one, two, fxId, plays } = await presetRig();
    const out = await h.ok<SetEffect>('cue.setEffect', {
      cueId: two.id,
      replaces: fxId,
      effect: wave(ids, 0.9),
    });
    expect(out.unlinked).toEqual([
      {
        presetId: expect.any(String) as string,
        name: 'Warm wave',
        families: ['Effects'],
        fixtures: 3,
      },
    ]);
    expect(await plays(one.id)).toEqual([[0.5, [0, 1, 2], 'preset']]);
    expect(await plays(two.id)).toEqual([[0.9, [0, 1, 2], 'own']]);
    expect(out.cue.values[ids[0] as never]).toMatchObject({ Preset_All: { except: ['Effects'] } });
    // The copy is the cue's own now: changing it again unlinks nothing.
    const again = await h.ok<SetEffect>('cue.setEffect', {
      cueId: two.id,
      effect: { ...wave(ids, 0.2), id: out.effect.id },
    });
    expect(again.unlinked).toBeUndefined();
    expect(await plays(two.id)).toEqual([[0.2, [0, 1, 2], 'own']]);
  });

  it('unlinks the values too when the setting says the whole preset', async () => {
    const { h, ids, two, fxId, shown } = await presetRig();
    await h.ok('settings.update', { 'presets.unlink': 'preset' });
    const out = await h.ok<SetEffect>('cue.setEffect', {
      cueId: two.id,
      replaces: fxId,
      effect: wave(ids, 0.9),
    });
    expect(out.unlinked?.[0]?.families).toEqual(['Color', 'Effects']);
    expect(out.cue.values[ids[0] as never]).toMatchObject(WARM);
    expect(await shown(two.id, ids[0])).toMatchObject({ r: 1, g: 0.6, b: 0.2 });
  });

  it('splits or removes a preset effect for some lights; the others stay linked', async () => {
    const { h, ids, two, fxId, plays } = await presetRig();
    await h.ok('cue.setEffect', {
      cueId: two.id,
      replaces: fxId,
      effect: wave(ids, 0.9),
      fixtureIds: [ids[0]],
    });
    expect(new Set((await plays(two.id)).map(String))).toEqual(
      new Set(['0.9,0,own', '0.5,1,2,preset']),
    );
    await h.ok('cue.removeEffect', { cueId: two.id, effectId: fxId });
    expect(await plays(two.id)).toEqual([[0.9, [0], 'own']]);
  });

  it('does the same in Live', async () => {
    const { h, ids, preset, fxId } = await presetRig();
    const effects = async () =>
      (await h.get<ProgrammerBuffer>('/programmer')).body.effects.map((fx) => [
        fx.size,
        (fx.targets.fixtureIds ?? []).map((id) => ids.indexOf(id)),
      ]);
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: ids });
    const out = await h.ok<SetEffect>('programmer.setEffect', {
      replaces: fxId,
      effect: wave(ids, 0.9),
    });
    expect(out.unlinked?.[0]).toMatchObject({ families: ['Effects'], fixtures: 3 });
    expect(await effects()).toEqual([[0.9, [0, 1, 2]]]);
    await h.ok('programmer.setEffect', {
      effect: { ...wave(ids, 0.1), id: out.effect.id },
      fixtureIds: [ids[2]],
    });
    expect(await effects()).toEqual([
      [0.9, [0, 1]],
      [0.1, [2]],
    ]);
    await h.ok('programmer.removeEffect', { effectId: out.effect.id, fixtureIds: [ids[0]] });
    expect(await effects()).toEqual([
      [0.9, [1]],
      [0.1, [2]],
    ]);
    // Applied again, the preset takes over from the copies.
    await h.ok('programmer.applyPreset', { presetId: preset.id, fixtureIds: ids });
    expect(await effects()).toEqual([]);
  });
});
