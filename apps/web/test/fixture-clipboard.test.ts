import { effectInstanceSchema, newId } from '@beacon/core';
import type { CueRecord, EffectInstance, FixtureValues } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  LIVE_PARTS,
  NO_PARTS,
  buildLivePaste,
  buildPaste,
  clipFromLive,
  liveParts,
} from '../src/lib/cue-clipboard.js';
import {
  copyAllLive,
  copyFixtures,
  clipFamily,
  countValues,
  pasteTargets,
  restrictClip,
} from '../src/lib/fixture-clipboard.js';
import { makeCue } from './program-helpers.js';

const F1 = newId<never>() as string;
const F2 = newId<never>() as string;
const F3 = newId<never>() as string;
const F4 = newId<never>() as string;
const RED = newId<never>() as string;
const raw = (value: number) => ({ kind: 'raw' as const, value });

const profiles: Record<string, string> = { [F1]: 'par', [F2]: 'par', [F3]: 'par', [F4]: 'mover' };
const profileOf = (id: string) => profiles[id];

const held = (): FixtureValues =>
  ({
    [F1]: {
      Dimmer: raw(0.8),
      Preset_Color: { kind: 'preset', presetId: RED },
      Pan: raw(0.25),
    },
    [F2]: { Dimmer: raw(0.4) },
    [F4]: { Dimmer: raw(1) },
  }) as never;

const effect = (targets: EffectInstance['targets']): EffectInstance =>
  effectInstanceSchema.parse({
    id: newId(),
    name: 'Pulse',
    targets,
    kind: 'waveform',
    attributes: 'Intensity',
    waveform: 'sine',
    rate: { mode: 'tempo', multiplier: 2 },
    size: 1,
    offset: 0,
    mode: 'relative',
    phase: { start: 0, spreadDeg: 360 },
    grouping: { blocks: 1, wings: 1, direction: 'forward' },
  });

const live = { kind: 'live' } as const;

describe('countValues', () => {
  it('adds up the attribute values of every fixture', () => {
    expect(countValues(held())).toBe(5);
    expect(countValues({})).toBe(0);
  });
});

describe('copyFixtures', () => {
  it('takes only the selected fixtures, keeps preset references as references', () => {
    const clip = copyFixtures({
      values: held(),
      effects: [],
      selection: [F1, F3],
      profileOf,
      source: { kind: 'cue', number: '3' },
    });
    expect(clip?.fixtureIds).toEqual([F1]);
    expect(clip?.values[F1 as never]).toEqual(held()[F1 as never]);
    expect(clip?.values[F1 as never]?.['Preset_Color']).toEqual({
      kind: 'preset',
      presetId: RED,
    });
    expect(clip?.profiles).toEqual({ [F1]: 'par' });
    expect(countValues(clip?.values ?? {})).toBe(3);
  });

  it('is null when the selected fixtures hold nothing', () => {
    expect(
      copyFixtures({ values: held(), effects: [], selection: [F3], profileOf, source: live }),
    ).toBeNull();
    expect(
      copyFixtures({ values: undefined, effects: [], selection: [F1], profileOf, source: live }),
    ).toBeNull();
  });

  it('copies the effects that touch only the selected fixtures, not group effects', () => {
    const mine = effect({ fixtureIds: [F1, F2] as never });
    const wider = effect({ fixtureIds: [F1, F3] as never });
    const group = effect({ groupId: newId<never>() });
    const clip = copyFixtures({
      values: held(),
      effects: [mine, wider, group],
      selection: [F1, F2],
      profileOf,
      source: live,
    });
    expect(clip?.effects.map((e) => e.id)).toEqual([mine.id]);
  });

  it('an effect alone is worth copying', () => {
    const mine = effect({ fixtureIds: [F3] as never });
    const clip = copyFixtures({
      values: held(),
      effects: [mine],
      selection: [F3],
      profileOf,
      source: live,
    });
    expect(clip?.fixtureIds).toEqual([F3]);
    expect(clip?.effects).toHaveLength(1);
  });
});

describe('pasteTargets', () => {
  it('puts a clip of several fixtures back on the fixtures it came from', () => {
    const clip = copyFixtures({
      values: held(),
      effects: [],
      selection: [F1, F2],
      profileOf,
      source: live,
    });
    const paste = pasteTargets(clip!, [F3], profileOf);
    expect(paste.fixtureIds).toEqual([F1, F2]);
    expect(Object.keys(paste.values)).toEqual([F1, F2]);
  });

  it('applies a one-fixture clip to every selected fixture of the same profile', () => {
    const clip = copyFixtures({
      values: held(),
      effects: [effect({ fixtureIds: [F1] as never })],
      selection: [F1],
      profileOf,
      source: live,
    });
    const paste = pasteTargets(clip!, [F2, F3, F4], profileOf);
    // F4 is a mover: not the same profile.
    expect(paste.fixtureIds).toEqual([F2, F3]);
    expect(paste.values[F2 as never]).toEqual(held()[F1 as never]);
    expect(paste.values[F3 as never]).toEqual(held()[F1 as never]);
    expect(paste.values[F4 as never]).toBeUndefined();
    // The copy of the effect follows the paste and has its own id.
    expect(paste.effects[0]?.targets.fixtureIds).toEqual([F2, F3]);
    expect(paste.effects[0]?.id).not.toBe(clip?.effects[0]?.id);
  });

  it('a one-fixture clip stays on its fixture when none of the same profile is selected', () => {
    const clip = copyFixtures({
      values: held(),
      effects: [],
      selection: [F1],
      profileOf,
      source: live,
    });
    expect(pasteTargets(clip!, [F4], profileOf).fixtureIds).toEqual([F1]);
    expect(pasteTargets(clip!, [], profileOf).fixtureIds).toEqual([F1]);
  });

  it('does not alias the clip, so a paste can be repeated', () => {
    const clip = copyFixtures({
      values: held(),
      effects: [],
      selection: [F2],
      profileOf,
      source: live,
    })!;
    const first = pasteTargets(clip, [F2], profileOf);
    (first.values[F2 as never] as Record<string, unknown>)['Dimmer'] = raw(0);
    expect(clip.values[F2 as never]?.['Dimmer']).toEqual(raw(0.4));
  });
});

describe('copyAllLive', () => {
  it('is an exact clip of every value and effect', () => {
    const fx = effect({ groupId: newId<never>() });
    const clip = copyAllLive(held(), [fx], profileOf);
    expect(clip?.exact).toBe(true);
    expect([...(clip?.fixtureIds ?? [])].sort()).toEqual([F1, F2, F4]);
    // An exact clip of one fixture does not follow the selection.
    const one = copyAllLive({ [F1]: { Dimmer: raw(1) } }, [], profileOf);
    expect(pasteTargets(one!, [F2, F3], profileOf).fixtureIds).toEqual([F1]);
  });

  it('is null when Live is empty', () => {
    expect(copyAllLive({}, [], profileOf)).toBeNull();
    expect(copyAllLive(undefined, [], profileOf)).toBeNull();
  });
});

describe('a Live clip on the cue clipboard', () => {
  const cuelistId = newId<never>();
  const target = (values: FixtureValues): CueRecord =>
    makeCue(cuelistId, '5', {
      name: 'Keep me',
      values,
      timing: { fadeSec: 4 },
      mode: 'tracking',
    });

  it('is a synthesized cue of the values and effects, flagged live', () => {
    const fx = effect({ fixtureIds: [F1] as never });
    const clip = clipFromLive(held(), [fx]);
    expect(clip.live).toBe(true);
    expect(clip.cues).toHaveLength(1);
    expect(clip.cues[0]?.cue.values).toEqual(held());
    expect(clip.cues[0]?.cue.effects).toHaveLength(1);
  });

  it('Paste Special only offers values and effects: cue properties are never carried', () => {
    expect(LIVE_PARTS).toMatchObject({
      fade: false,
      trigger: false,
      link: false,
      mark: false,
      mode: false,
      text: false,
      effects: true,
    });
    const everything = { ...LIVE_PARTS, fade: true, trigger: true, text: true, mode: true };
    expect(liveParts(everything)).toMatchObject({
      fade: false,
      trigger: false,
      text: false,
      mode: false,
    });
    expect(liveParts(null)).toEqual(LIVE_PARTS);
  });

  it('Paste onto selected cues MERGES the values; nothing else on the cue is touched', () => {
    const clip = clipFromLive(held(), [effect({ fixtureIds: [F1] as never })]);
    const cue = target({ [F3]: { Dimmer: raw(0.1) } });
    const plan = buildLivePaste({
      cuelistId,
      clip,
      parts: null,
      targets: [],
      selected: [cue],
      afterCueId: cue.id,
    });
    expect(plan?.kind).toBe('merge');
    if (plan?.kind !== 'merge') return;
    expect(plan.input.cueIds).toEqual([cue.id]);
    expect(plan.input.values).toEqual(held());
    expect(plan.input.effects).toHaveLength(1);
    // The effect is a copy with a new id.
    expect(plan.input.effects?.[0]?.id).not.toBe(clip.cues[0]?.cue.effects[0]?.id);
    // Only values and effects are in the request: no fade, trigger, name or mode.
    expect(Object.keys(plan.input).sort()).toEqual(['cueIds', 'effects', 'values']);
  });

  it('Paste with no cue selected makes a new cue holding just those values', () => {
    const clip = clipFromLive(held(), []);
    const plan = buildLivePaste({
      cuelistId,
      clip,
      parts: null,
      targets: [],
      selected: [],
      afterCueId: null,
    });
    expect(plan?.kind).toBe('new');
    if (plan?.kind !== 'new') return;
    const insert = (plan.input as { insert: Record<string, unknown>[] }).insert[0]!;
    expect(insert['values']).toEqual(held());
    for (const key of ['name', 'mode', 'timing', 'trigger', 'link', 'markEnabled']) {
      expect(insert).not.toHaveProperty(key);
    }
  });

  it('Paste Special takes apart the families', () => {
    const clip = clipFromLive(held(), []);
    const cue = target({});
    const plan = buildLivePaste({
      cuelistId,
      clip,
      parts: { ...NO_PARTS, families: { ...NO_PARTS.families, position: true } },
      targets: [],
      selected: [cue],
      afterCueId: null,
    });
    if (plan?.kind !== 'merge') throw new Error('expected a merge');
    expect(plan.input.values).toEqual({ [F1]: { Pan: raw(0.25) } });
    expect(plan.input.effects).toBeUndefined();
  });

  it('nothing ticked, or nothing in the chosen families, pastes nothing', () => {
    const clip = clipFromLive({ [F2]: { Dimmer: raw(1) } }, []);
    const base = { cuelistId, clip, targets: [], selected: [target({})], afterCueId: null };
    expect(buildLivePaste({ ...base, parts: NO_PARTS })).toBeNull();
    expect(
      buildLivePaste({
        ...base,
        parts: { ...NO_PARTS, families: { ...NO_PARTS.families, color: true } },
      }),
    ).toBeNull();
  });

  it('a normal cue clip is not affected by the Live handling in buildPaste', () => {
    const cue = target({ [F1]: { Dimmer: raw(1) } });
    const input = buildPaste({
      cuelistId,
      clip: { cues: [{ sourceCuelistId: cuelistId, cue }] },
      parts: null,
      targets: [],
      afterCueId: null,
    });
    expect((input as { insert: unknown[] }).insert).toHaveLength(1);
  });
});

describe('restrictClip (Paste special)', () => {
  const all = { intensity: true, color: true, position: true, beam: true };
  const none = { intensity: false, color: false, position: false, beam: false };
  const make = () =>
    copyFixtures({
      values: {
        [F1]: {
          Dimmer: raw(0.8),
          ColorAdd_R: raw(0.5),
          Color: { kind: 'color', color: { r: 1, g: 0, b: 0, whiteBoost: false } },
          Pan: raw(0.25),
          Zoom: raw(0.1),
          Preset_Color: { kind: 'preset', presetId: RED },
          Preset_All: { kind: 'preset', presetId: RED },
        },
      } as never,
      effects: [effect({ fixtureIds: [F1] as never })],
      selection: [F1],
      profileOf,
      source: live,
    })!;

  it('keeps only the ticked value types', () => {
    const color = restrictClip(make(), { families: { ...none, color: true }, effects: false });
    expect(Object.keys(color.values[F1 as never] ?? {}).sort()).toEqual([
      'Color',
      'ColorAdd_R',
      'Preset_All',
      'Preset_Color',
    ]);
    expect(color.effects).toEqual([]);
    const position = restrictClip(make(), {
      families: { ...none, position: true },
      effects: false,
    });
    expect(Object.keys(position.values[F1 as never] ?? {}).sort()).toEqual(['Pan', 'Preset_All']);
    const beam = restrictClip(make(), { families: { ...none, beam: true }, effects: false });
    expect(Object.keys(beam.values[F1 as never] ?? {}).sort()).toEqual(['Preset_All', 'Zoom']);
    const intensity = restrictClip(make(), {
      families: { ...none, intensity: true },
      effects: false,
    });
    expect(Object.keys(intensity.values[F1 as never] ?? {}).sort()).toEqual([
      'Dimmer',
      'Preset_All',
    ]);
  });

  it('takes the effects only when asked, and with nothing ticked keeps no values', () => {
    const fx = restrictClip(make(), { families: none, effects: true });
    expect(fx.values).toEqual({});
    expect(fx.effects).toHaveLength(1);
    expect(fx.fixtureIds).toEqual([F1]);
    const nothing = restrictClip(make(), { families: none, effects: false });
    expect(nothing.fixtureIds).toEqual([]);
    expect(countValues(nothing.values)).toBe(0);
  });

  it('everything ticked is the whole clip', () => {
    const whole = restrictClip(make(), { families: all, effects: true });
    expect(whole.values).toEqual(make().values);
  });

  it('a one-fixture clip still follows the selection after it was cut down', () => {
    const color = restrictClip(make(), { families: { ...none, color: true }, effects: false });
    const paste = pasteTargets(color, [F2, F3], profileOf);
    expect(paste.fixtureIds).toEqual([F2, F3]);
    expect(Object.keys(paste.values[F2 as never] ?? {})).not.toContain('Dimmer');
  });

  it('puts a preset reference in the family of its category', () => {
    expect(clipFamily('Preset_Color')).toBe('color');
    expect(clipFamily('Preset_Position')).toBe('position');
    expect(clipFamily('Preset_All')).toBeNull();
    expect(clipFamily('Preset_C0123456789ab')).toBeNull();
    expect(clipFamily('Dimmer')).toBe('intensity');
    expect(clipFamily('ColorAdd_R.2')).toBe('color');
  });
});
