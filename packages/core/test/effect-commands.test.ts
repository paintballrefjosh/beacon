import { describe, expect, it } from 'vitest';
import {
  cueCreate,
  cueUpdate,
  effectCreate,
  effectDelete,
  effectInstanceSchema,
  effectPatchSchema,
  effectTemplateSchema,
  effectUpdate,
  getCommandDefinition,
  newId,
  playbackTopicEventSchema,
  presetRecordFromProgrammer,
  programmerBufferSchema,
  programmerClearEffects,
  programmerRemoveEffect,
  programmerSetEffect,
  programmerStateSchema,
  statePreviewSchema,
  tempoSet,
  tempoTap,
} from '../src/index.js';
import type { EffectId, FixtureId } from '../src/index.js';

const chase = () => ({
  id: newId<EffectId>(),
  name: 'Chase',
  targets: {},
  kind: 'color-chase',
  attributes: 'Color',
  colors: [{ r: 1, g: 0, b: 0 }],
  rate: { mode: 'tempo', multiplier: 1 },
  size: 1,
});

describe('effect commands', () => {
  it('programmer effect commands edit the programmer without undo', () => {
    for (const def of [programmerSetEffect, programmerRemoveEffect, programmerClearEffects]) {
      expect(def.permission, def.name).toBe('program.edit');
      expect(def.undoable, def.name).toBe(false);
      expect(getCommandDefinition(def.name)).toBe(def);
    }
  });

  it('programmer.setEffect accepts templates (empty targets) but needs kind-specific fields', () => {
    expect(programmerSetEffect.input.safeParse({ effect: chase() }).success).toBe(true);
    const noColors = { ...chase(), colors: undefined };
    expect(programmerSetEffect.input.safeParse({ effect: noColors }).success).toBe(false);
    // Defaults are filled in.
    const parsed = programmerSetEffect.input.parse({ effect: chase() });
    expect(parsed.effect).toMatchObject({
      offset: 0,
      mode: 'relative',
      phase: { start: 0, spreadDeg: 0 },
      grouping: { blocks: 1, wings: 1, direction: 'forward' },
    });
  });

  it('an effect instance (unlike a template) needs targets', () => {
    expect(effectInstanceSchema.safeParse(chase()).success).toBe(false);
    expect(effectTemplateSchema.safeParse(chase()).success).toBe(true);
    const targeted = { ...chase(), targets: { fixtureIds: [newId<FixtureId>()] } };
    expect(effectInstanceSchema.safeParse(targeted).success).toBe(true);
  });

  it('the effect library commands are undoable program edits', () => {
    for (const def of [effectCreate, effectUpdate, effectDelete]) {
      expect(def.permission, def.name).toBe('program.edit');
      expect(def.undoable, def.name).toBe(true);
    }
    expect(effectDelete.destructive).toBe(true);
    // The id is optional on create (the server assigns it).
    const { id: _id, ...noId } = chase();
    expect(effectCreate.input.safeParse({ effect: noId, name: 'Rainbow' }).success).toBe(true);
  });

  it('effect.update patches any subset of fields and clears optional ones with null', () => {
    expect(effectPatchSchema.safeParse({}).success).toBe(true);
    expect(
      effectPatchSchema.safeParse({ name: 'x', rate: { mode: 'hz', hz: 2 }, duty: null }).success,
    ).toBe(true);
    expect(effectPatchSchema.safeParse({ size: -1 }).success).toBe(false);
    // Required fields cannot be cleared.
    expect(effectPatchSchema.safeParse({ rate: null }).success).toBe(false);
    expect(
      effectUpdate.input.safeParse({ effectId: newId<EffectId>(), patch: { size: 0.5 } }).success,
    ).toBe(true);
  });

  it('cues take stopEffects, and presets can record effects from the programmer', () => {
    const cuelistId = newId<never>();
    const stop = [newId<EffectId>()];
    expect(cueCreate.input.safeParse({ cuelistId, stopEffects: stop }).success).toBe(true);
    expect(cueUpdate.input.safeParse({ cueId: newId<never>(), stopEffects: null }).success).toBe(
      true,
    );
    expect(
      presetRecordFromProgrammer.input.parse({ category: 'Beam', includeEffects: true }),
    ).toMatchObject({ includeEffects: true });
  });
});

describe('tempo commands and state', () => {
  it('tempo.set takes 20..300 BPM, tempo.tap reports the tapped BPM', () => {
    expect(tempoSet.permission).toBe('playback.run');
    expect(tempoSet.liveOutput).toBe(true);
    expect(tempoSet.input.safeParse({ bpm: 20 }).success).toBe(true);
    expect(tempoSet.input.safeParse({ bpm: 300 }).success).toBe(true);
    expect(tempoSet.input.safeParse({ bpm: 19 }).success).toBe(false);
    expect(tempoTap.output.safeParse({ bpm: 87.5 }).success).toBe(true);
    expect(tempoTap.output.safeParse({ bpm: 0 }).success).toBe(false);
  });

  it('the playback topic carries tempo events', () => {
    const event = { type: 'tempo', tempo: { bpm: 120, beatPhase: 0.5 } };
    expect(playbackTopicEventSchema.safeParse(event).success).toBe(true);
    expect(
      playbackTopicEventSchema.safeParse({ type: 'tempo', tempo: { bpm: 120, beatPhase: 1.5 } })
        .success,
    ).toBe(false);
  });

  it('programmer buffers default to no effects; the state adds the compiled ones', () => {
    const buffer = programmerBufferSchema.parse({
      selection: [],
      stepping: null,
      values: {},
      mode: 'live',
      target: null,
      highlight: false,
    });
    expect(buffer.effects).toEqual([]);
    const state = programmerStateSchema.parse({ ...buffer, programEffects: [] });
    expect(state.programEffects).toEqual([]);
    expect(statePreviewSchema.shape.effects.parse(undefined)).toEqual([]);
    expect(statePreviewSchema.shape.programEffects.parse(undefined)).toEqual([]);
  });
});
