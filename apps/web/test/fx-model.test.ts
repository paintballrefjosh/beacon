import { bakePhases, effectCycles, effectEntryValue, newId } from '@beacon/core';
import type { FixtureId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  buildPreviewModel,
  draftPhases,
  draftToEffect,
  effectToDraft,
  evaluatePreview,
  formatRate,
  newDraft,
  quickDraft,
  spatialPhases,
  validateDraft,
} from '../src/lib/fx-model.js';
import type { EffectDraft, PreviewFixture } from '../src/lib/fx-model.js';

const targets = { fixtureIds: [newId<FixtureId>(), newId<FixtureId>()] };

function named(draft: EffectDraft, name = 'Test'): EffectDraft {
  return { ...draft, name };
}

function fixtures(count: number): PreviewFixture[] {
  return Array.from({ length: count }, (_, i) => ({
    id: String(i),
    label: `F${i}`,
    position: { x: i * 2, y: 0, z: 0 },
  }));
}

describe('effect draft <-> EffectInstance', () => {
  it('round-trips every kind', () => {
    for (const kind of ['waveform', 'position-shape', 'color-chase', 'spatial'] as const) {
      const draft = named({ ...newDraft(kind), fadeInSec: 0.5, fadeOutSec: 1 });
      const effect = draftToEffect(draft, targets);
      expect(effect.kind).toBe(kind);
      expect(effect.targets).toEqual(targets);
      const back = effectToDraft(effect);
      expect(draftToEffect(back, targets)).toEqual(effect);
    }
  });

  it('keeps Overlap, also in a spatial effect', () => {
    const overlap = { amount: 0.25, per: 'fixture' as const };
    const draft = named({ ...newDraft('waveform'), overlap });
    const effect = draftToEffect(draft, targets);
    expect(effect.overlap).toEqual(overlap);
    expect(effectToDraft(effect).overlap).toEqual(overlap);
    expect(draftToEffect({ ...draft, overlap: undefined }, targets).overlap).toBeUndefined();
    const spatial = draftToEffect(named({ ...newDraft('spatial'), overlap }), targets);
    expect(spatial.overlap).toEqual(overlap);
  });

  it('previews turns: one fixture runs, the others wait at the low end', () => {
    const draft = named({
      ...newDraft('waveform'),
      overlap: { amount: 0, per: 'cycle' as const },
    });
    const dots = evaluatePreview(buildPreviewModel(draft, fixtures(4)), 1.5 / 4);
    expect(dots.map((d) => d.waiting ?? false)).toEqual([true, false, true, true]);
    expect(dots[1]?.x).toBeCloseTo(0.5, 5);
    expect(dots.map((d) => Math.round(d.value * 1000) / 1000)).toEqual([0, 1, 0, 0]);
  });

  it('previews the turns of a spatial effect in the order the fixtures stand', () => {
    const draft = named({
      ...newDraft('spatial'),
      overlap: { amount: 0, per: 'cycle' as const },
      grouping: { blocks: 1, wings: 1, direction: 'reverse' },
    });
    const dots = evaluatePreview(buildPreviewModel(draft, fixtures(4)), 0.5 / 4);
    expect(dots.map((d) => Math.round(d.value * 1000) / 1000)).toEqual([0, 0, 0, 1]);
    expect(dots.map((d) => d.waiting ?? false)).toEqual([true, true, true, false]);
  });

  it('writes only the fields of the kind', () => {
    const shape = draftToEffect(named(newDraft('position-shape')), targets);
    expect(shape.attributes).toBe('Position');
    expect(shape.shape).toBe('circle');
    expect(shape.waveform).toBeUndefined();
    expect(shape.colors).toBeUndefined();
    const chase = draftToEffect(named(newDraft('color-chase')), targets);
    expect(chase.attributes).toBe('Color');
    expect(chase.mode).toBe('absolute');
    expect(chase.colors).toHaveLength(2);
    expect(chase.shape).toBeUndefined();
    const spatial = draftToEffect(named(newDraft('spatial')), targets);
    expect(spatial.spatial).toEqual({ axis: 'x', widthM: 4 });
  });

  it('keeps an explicit attribute list and the duty of a square wave', () => {
    const draft = named({
      ...newDraft('waveform'),
      attributes: ['Dimmer', 'Shutter1Strobe'],
      waveform: 'square',
      duty: 0.25,
    });
    const effect = draftToEffect(draft, targets);
    expect(effect.attributes).toEqual(['Dimmer', 'Shutter1Strobe']);
    expect(effect.duty).toBe(0.25);
    // A sine has no duty even when the draft still carries one.
    expect(draftToEffect({ ...draft, waveform: 'sine' }, targets).duty).toBeUndefined();
  });

  it('prefills the quick effects with a valid effect each', () => {
    for (const key of ['intensityPulse', 'rainbowChase', 'circle'] as const) {
      const draft = named(quickDraft(key));
      expect(validateDraft(draft)).toEqual([]);
    }
    expect(quickDraft('rainbowChase').kind).toBe('color-chase');
    expect(quickDraft('circle').kind).toBe('position-shape');
    expect(quickDraft('intensityPulse').kind).toBe('waveform');
  });
});

describe('draft validation', () => {
  it('accepts a good draft', () => {
    expect(validateDraft(named(newDraft()))).toEqual([]);
  });

  it('reports the fields that are wrong', () => {
    const fields = (draft: EffectDraft) => validateDraft(draft).map((issue) => issue.field);
    expect(fields(newDraft())).toContain('name');
    expect(fields(named({ ...newDraft(), attributes: [] }))).toContain('attributes');
    expect(fields(named({ ...newDraft(), rate: { mode: 'hz', hz: 0 } }))).toContain('rate');
    expect(fields(named({ ...newDraft(), rate: { mode: 'tempo', multiplier: -1 } }))).toContain(
      'rate',
    );
    expect(fields(named({ ...newDraft(), size: -1 }))).toContain('size');
    expect(fields(named({ ...newDraft(), fadeInSec: -1 }))).toEqual(['fadeInSec']);
    expect(fields(named({ ...newDraft('color-chase'), colors: [] }))).toContain('colors');
    expect(
      fields(named({ ...newDraft(), grouping: { blocks: 0, wings: 1, direction: 'forward' } })),
    ).toContain('grouping');
    expect(fields(named({ ...newDraft('spatial'), spatial: { axis: 'x', widthM: 0 } }))).toContain(
      'spatial',
    );
  });

  it('refuses to build an invalid effect', () => {
    expect(() => draftToEffect(named({ ...newDraft(), size: -1 }), targets)).toThrow();
  });
});

describe('preview maths', () => {
  it('uses the phases the compiler bakes', () => {
    const draft = named({
      ...newDraft('waveform'),
      phase: { start: 90, spreadDeg: 360 },
      grouping: { blocks: 2, wings: 1, direction: 'bounce' },
    });
    const model = buildPreviewModel(draft, fixtures(6));
    const baked = bakePhases(6, draft.phase, draft.grouping);
    expect(model.phases).toEqual(baked);
    expect(Array.from(model.fx.phases)).toEqual(baked.map((p) => Math.fround(p)));
    expect(draftPhases(draft, fixtures(6))).toEqual(baked);
  });

  it('spreads 360 degrees evenly in unison-free chases', () => {
    const draft = named({ ...newDraft('color-chase'), phase: { start: 0, spreadDeg: 360 } });
    const model = buildPreviewModel(draft, fixtures(4));
    expect(model.phases).toEqual([0, 0.25, 0.5, 0.75]);
    expect(model.perDot).toBe(3);
    expect(model.fx.steps).toBe(2);
  });

  it('takes spatial phases from the position on the axis', () => {
    const draft = named({
      ...newDraft('spatial'),
      phase: { start: 0, spreadDeg: 0 },
      spatial: { axis: 'x', widthM: 4 },
    });
    // x = 0, 2, 4, 6: phases 0, 0.5, 0 (one full cycle), 0.5.
    expect(spatialPhases(fixtures(4), draft)).toEqual([0, 0.5, 0, 0.5]);
    const reversed = { ...draft, grouping: { ...draft.grouping, direction: 'reverse' as const } };
    expect(spatialPhases(fixtures(4), reversed)[1]).toBe(0.5);
    expect(spatialPhases(fixtures(4), reversed)[3]).toBe(0.5);
  });

  it('evaluates the dots like the shared evaluator', () => {
    const draft = named({
      ...newDraft('waveform'),
      waveform: 'triangle',
      phase: { start: 0, spreadDeg: 360 },
    });
    const model = buildPreviewModel(draft, fixtures(4));
    for (const beats of [0, 0.3, 1.7]) {
      const cycles = effectCycles(model.fx, 0, beats);
      const dots = evaluatePreview(model, cycles);
      expect(dots).toHaveLength(4);
      dots.forEach((dot, i) => {
        expect(dot.value).toBeCloseTo(effectEntryValue(model.fx, i, cycles, 0.5), 6);
        expect(dot.phase).toBe(model.phases[i]);
      });
    }
  });

  it('shows the color a chase fixture has now', () => {
    const draft = named({ ...newDraft('color-chase'), phase: { start: 0, spreadDeg: 360 } });
    const model = buildPreviewModel(draft, fixtures(2));
    // First half of the cycle: fixture 0 is on step 0 (red), fixture 1 (half a cycle ahead)
    // is on step 1 (blue).
    const dots = evaluatePreview(model, effectCycles(model.fx, 0, 0.1));
    expect(dots[0]?.rgb?.[0]).toBeGreaterThan(0.9);
    expect(dots[0]?.rgb?.[2]).toBeLessThan(0.1);
    expect(dots[1]?.rgb?.[2]).toBeGreaterThan(0.9);
    expect(dots[1]?.rgb?.[0]).toBeLessThan(0.1);
  });

  it('formats rates', () => {
    expect(formatRate({ mode: 'tempo', multiplier: 0.5 }, 'beat')).toBe('½× beat');
    expect(formatRate({ mode: 'tempo', multiplier: 2 }, 'beat')).toBe('2× beat');
    expect(formatRate({ mode: 'hz', hz: 1.5 }, 'beat')).toBe('90 BPM');
  });
});
