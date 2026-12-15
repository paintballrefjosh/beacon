import { cueSetValues, expandPresetEffects, presetRefFixtures } from '@beacon/core';
import type { EffectInstance, FixtureValues } from '@beacon/core';
import { useCallback, useMemo, useRef } from 'react';
import { cueEffectRows } from '../lib/fx-resolve.js';
import { cueEditFromProgrammerCall, cueEditValues, mergeCueEditCalls } from '../lib/edit-target.js';
import type { CueEditCall } from '../lib/edit-target.js';
import { editTarget, useEditTargetState } from '../state/edit-target.js';
import { useLiveCommand } from './live-command.js';
import type { LiveCommand } from './live-command.js';
import { useActiveCue } from './playback.js';
import { usePresetSource } from './preset-links.js';
import { useProgrammer } from './programmer.js';
import { useCuelist, usePresets } from './program.js';
import { useCan } from './session.js';
import { useShowLock } from './show-lock.js';

const NO_EFFECTS: readonly EffectInstance[] = [];
const NO_PLAYING: readonly PlayingEffect[] = [];

/** An effect the target plays, and the FX preset it comes from (`null`: the effect's own). */
export interface PlayingEffect {
  effect: EffectInstance;
  presetId: string | null;
}

/** Why the value controls are disabled for the current target (`null`: they are enabled). */
export type EditBlock = 'readOnly' | 'locked' | 'selectOne' | 'loading' | null;

export interface EditTarget {
  kind: 'live' | 'cue' | 'many';
  cuelistId: string | null;
  cueId: string | null;
  cuelistName: string;
  cueNumber: string;
  cueName: string;
  /** How many cues are selected (`many`). */
  count: number;
  /** The target cue is the running cue of its cuelist: edits show on the output at once. */
  cueIsLive: boolean;
  /** May the value controls be used? */
  editable: boolean;
  blocked: EditBlock;
  /** What the value controls show: the programmer's values, or what the target cue holds. */
  values: FixtureValues | undefined;
  /** The effects the target holds itself: Live's, or the cue's own. */
  effects: readonly EffectInstance[];
  /**
   * The effects that play for the target: Live's, or the ones the cue runs (recorded in it or
   * tracked from earlier cues, not the ones it stops), then those of the FX presets its values
   * reference, each tagged with its preset. The panels mark these on the selection.
   */
  playingEffects: readonly PlayingEffect[];
  /**
   * Run a programmer command from a value control. Live: the programmer as always. A cue: the
   * same command becomes one `cue.setValues` on that cue. Anything with no meaning inside a cue
   * is dropped.
   */
  run: LiveCommand;
  /** Take attributes out of the target cue for some fixtures (a cue target only). */
  release: (attributes: readonly string[], fixtureIds: readonly string[]) => void;
  backToLive: () => void;
}

/**
 * The edit target (SPEC §5.4) with everything a panel needs to show it and to edit through it.
 * The target itself follows the Cuelists panel's selection (`state/edit-target.ts`); this hook
 * adds the cue's data, whether it is running, the user's permissions and Show Lock, and a `run`
 * that sends a value control's command to the right place.
 */
export function useEditTarget(): EditTarget {
  const state = useEditTargetState();
  const can = useCan();
  const lock = useShowLock();
  const live = useLiveCommand();
  const buffer = useProgrammer();
  const presets = usePresets();
  const presetSource = usePresetSource();
  const cuelistId = state.kind === 'live' ? null : state.cuelistId;
  const cueId = state.kind === 'cue' ? state.cueId : null;
  const cuelist = useCuelist(cuelistId);
  const active = useActiveCue(cuelistId);

  const cue = cuelist.data?.cues.find((c) => c.id === cueId) ?? null;
  const values = useMemo<FixtureValues | undefined>(() => {
    if (state.kind === 'live') return buffer?.values;
    if (state.kind === 'many' || !cuelist.data || !cueId) return undefined;
    return cueEditValues(cuelist.data, cueId, presetSource);
  }, [state.kind, buffer?.values, cuelist.data, cueId, presetSource]);

  const presetList = presets.data;
  const playingEffects = useMemo<readonly PlayingEffect[]>(() => {
    let own: readonly EffectInstance[] = NO_EFFECTS;
    if (state.kind === 'live') own = buffer?.effects ?? NO_EFFECTS;
    else if (state.kind === 'cue' && cuelist.data && cueId) {
      own = cueEffectRows(cuelist.data.cues, cueId)
        .filter((row) => row.state !== 'stopped')
        .map((row) => row.effect);
    }
    const out: PlayingEffect[] = own.map((effect) => ({ effect, presetId: null }));
    if (values && Array.isArray(presetList)) {
      const byId = new Map(presetList.map((p) => [p.id as string, p]));
      const fixtures = presetRefFixtures(values);
      const refs = new Map([...fixtures.keys()].map((id) => [id, true]));
      try {
        for (const p of expandPresetEffects(refs, { presets: byId }, fixtures)) {
          out.push({ effect: p.effect, presetId: p.presetId });
        }
      } catch {
        // A preset with an effect that cannot be read adds no effects to the list.
      }
    }
    return out.length === 0 ? NO_PLAYING : out;
  }, [state.kind, buffer?.effects, cuelist.data, cueId, values, presetList]);

  const mayEdit = can('program.edit');
  let blocked: EditBlock = null;
  if (!mayEdit) blocked = 'readOnly';
  else if (state.kind === 'many') blocked = 'selectOne';
  else if (state.kind === 'cue') {
    if (lock.locked) blocked = 'locked';
    else if (!cue) blocked = 'loading';
  }

  // The controls send through refs so a command always sees the latest target and values.
  const latest = useRef({ state, values, blocked, presets: presets.data, presetSource });
  latest.current = { state, values, blocked, presets: presets.data, presetSource };

  // Edits made in the same moment (a pan/tilt pad sends two commands) go out as one cue edit,
  // so one gesture is one undo step.
  const queue = useRef<{ cueId: string; call: CueEditCall }[]>([]);
  const flushQueue = useCallback(async () => {
    const pending = queue.current;
    queue.current = [];
    const cueIds = [...new Set(pending.map((p) => p.cueId))];
    for (const cueId of cueIds) {
      const calls = mergeCueEditCalls(pending.filter((p) => p.cueId === cueId).map((p) => p.call));
      for (const call of calls) await live(cueSetValues, { cueId, ...call });
    }
  }, [live]);

  const run = useCallback(
    async (def: { name: string }, input: unknown) => {
      const now = latest.current;
      if (now.state.kind === 'live') {
        return (live as (d: unknown, i: unknown) => unknown)(def, input);
      }
      if (now.state.kind !== 'cue' || now.blocked !== null) return undefined;
      const categoryOf = (id: string) => now.presets?.find((p) => p.id === id)?.category;
      const calls = cueEditFromProgrammerCall(
        def.name,
        input,
        now.values,
        categoryOf,
        now.presetSource,
      );
      if (!calls) return undefined;
      const first = queue.current.length === 0;
      for (const call of calls) queue.current.push({ cueId: now.state.cueId, call });
      if (first) await Promise.resolve().then(flushQueue);
      return undefined;
    },
    [live, flushQueue],
  ) as unknown as LiveCommand;

  const release = useCallback(
    (attributes: readonly string[], fixtureIds: readonly string[]) => {
      const now = latest.current;
      if (now.state.kind !== 'cue' || now.blocked !== null || fixtureIds.length === 0) return;
      void live(cueSetValues, {
        cueId: now.state.cueId,
        fixtureIds: [...fixtureIds],
        release: [...attributes],
      });
    },
    [live],
  );

  return {
    kind: state.kind,
    cuelistId,
    cueId,
    cuelistName: cuelist.data?.name ?? '',
    cueNumber: cue?.number ?? '',
    cueName: cue?.name ?? '',
    count: state.kind === 'many' ? state.count : state.kind === 'cue' ? 1 : 0,
    cueIsLive: cueId !== null && active?.cueId === cueId && !active.releasing,
    editable: blocked === null,
    blocked,
    values,
    effects: state.kind === 'live' ? (buffer?.effects ?? NO_EFFECTS) : (cue?.effects ?? NO_EFFECTS),
    playingEffects,
    run,
    release,
    backToLive: editTarget.backToLive,
  };
}
