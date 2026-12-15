import { startedPresets, yieldToPreset } from '@beacon/core';
import type { AttributeValues, EffectInstance } from '@beacon/core';
import { stopEffectsOf } from '../api/effects-contract.js';

/** The cue fields effect resolution reads. */
export interface FxCue {
  id: string;
  number: string;
  mode: 'blocked' | 'tracking';
  effects: readonly EffectInstance[];
  /** Its own values: a preset applied in it takes over from earlier copies of its effects. */
  values?: Readonly<Record<string, AttributeValues | undefined>>;
}

export interface CueEffectRow {
  effect: EffectInstance;
  /** `recorded` in this cue, or `tracked` from an earlier one, or `stopped` by this cue. */
  state: 'recorded' | 'tracked' | 'stopped';
  /** The cue the effect was recorded in (tracked and stopped rows). */
  from: { cueId: string; cueNumber: string } | null;
}

/**
 * The effects of one cue as the Cue Editor shows them. A blocked cue runs exactly its own
 * effects. A tracking cue inherits the previous cue's effects, **first** drops the ones listed
 * in its `stopEffects` (they are shown as `stopped`), then adds or replaces its own by id.
 * (A blocked cue ignores `stopEffects`: there is nothing to stop.)
 *
 * The server resolves the same way (`resolveCuelistEffects` plus `stopEffects`); this mirror
 * exists to show where each effect comes from, which the cue list does not carry.
 */
export function cueEffectRows(cues: readonly FxCue[], cueId: string): CueEffectRow[] {
  const state = new Map<string, { effect: EffectInstance; cue: FxCue }>();
  for (const cue of cues) {
    if (cue.mode === 'blocked') state.clear();
    const stopped: CueEffectRow[] = [];
    if (cue.mode === 'tracking') {
      for (const id of stopEffectsOf(cue)) {
        const before = state.get(id);
        if (!before) continue;
        state.delete(id);
        stopped.push({
          effect: before.effect,
          state: 'stopped',
          from: { cueId: before.cue.id, cueNumber: before.cue.number },
        });
      }
    }
    if (cue.mode === 'tracking') {
      for (const [presetId, on] of startedPresets(cue.values ?? {})) {
        for (const [id, entry] of state) {
          const left = yieldToPreset([entry.effect], presetId, on)[0];
          if (left) state.set(id, { ...entry, effect: left });
          else state.delete(id);
        }
      }
    }
    for (const effect of cue.effects) state.set(effect.id, { effect, cue });
    if (cue.id === cueId) {
      const rows: CueEffectRow[] = [...state.values()].map(({ effect, cue: source }) =>
        source.id === cue.id
          ? { effect, state: 'recorded', from: null }
          : { effect, state: 'tracked', from: { cueId: source.id, cueNumber: source.number } },
      );
      return [...rows, ...stopped];
    }
  }
  return [];
}

/** Does the cue run, record or stop any effect? (The Cue Sheet's FX column.) */
export function cueHasEffects(cue: Pick<FxCue, 'effects'>): boolean {
  return cue.effects.length > 0 || stopEffectsOf(cue).length > 0;
}
