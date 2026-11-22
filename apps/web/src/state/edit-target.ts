import { useSyncExternalStore } from 'react';

/**
 * The edit target (SPEC §5.4): where colour, intensity, position and beam edits go.
 *
 *  - `live`: the user's programmer, which is live output (the Live tab, or no cue selected);
 *  - `cue`: exactly one cue is selected in a cuelist tab, so edits go INTO that cue and the
 *    output is not touched (unless that cue is the running cue);
 *  - `many`: several cues are selected; nothing can be edited until one is picked.
 *
 * The Cuelists panel publishes what is selected (the Live tab, or the selected cue rows of a
 * cuelist tab); every panel that edits values (the 2D Plan, the Programmer, the Inspector, the
 * Presets pool) reads the resolved target from here instead of passing it around. Like the
 * fixture selection and the cue focus it is a module-level store, so pop-out windows share it.
 */
export type EditSource =
  { kind: 'live' } | { kind: 'cues'; cuelistId: string; cueIds: readonly string[] };

export type EditTargetState =
  | { kind: 'live' }
  | { kind: 'cue'; cuelistId: string; cueId: string }
  | { kind: 'many'; cuelistId: string; count: number };

const LIVE: EditTargetState = Object.freeze({ kind: 'live' });

/** Resolve what the Cuelists panel has selected into an edit target (pure). */
export function resolveEditTarget(source: EditSource, forcedLive = false): EditTargetState {
  if (forcedLive || source.kind === 'live') return LIVE;
  const { cuelistId, cueIds } = source;
  if (cueIds.length === 0) return LIVE;
  const first = cueIds[0] as string;
  if (cueIds.length === 1) return Object.freeze({ kind: 'cue', cuelistId, cueId: first });
  return Object.freeze({ kind: 'many', cuelistId, count: cueIds.length });
}

const sameSource = (a: EditSource, b: EditSource): boolean => {
  if (a.kind === 'live' || b.kind === 'live') return a.kind === b.kind;
  return (
    a.cuelistId === b.cuelistId &&
    a.cueIds.length === b.cueIds.length &&
    a.cueIds.every((id, i) => id === b.cueIds[i])
  );
};

const sameState = (a: EditTargetState, b: EditTargetState): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'live' || b.kind === 'live') return true;
  if (a.kind === 'cue' && b.kind === 'cue') return a.cueId === b.cueId;
  return (
    a.kind === 'many' && b.kind === 'many' && a.cuelistId === b.cuelistId && a.count === b.count
  );
};

type Listener = () => void;

let source: EditSource = { kind: 'live' };
let forcedLive = false;
let state: EditTargetState = LIVE;
let liveRequests = 0;
const listeners = new Set<Listener>();

function emit(): void {
  const next = resolveEditTarget(source, forcedLive);
  const changed = !sameState(state, next);
  if (changed) state = next;
  for (const l of listeners) l();
}

export const editTarget = {
  get: (): EditTargetState => state,
  /** How many times "Back to Live" was pressed (the Cuelists panel follows it to its Live tab). */
  liveRequests: (): number => liveRequests,
  /** The Cuelists panel's Live tab is showing (or the panel closed): edits go to the programmer. */
  setLive: (): void => {
    if (source.kind === 'live' && !forcedLive) return;
    source = { kind: 'live' };
    forcedLive = false;
    emit();
  },
  /** The cue rows selected in a cuelist tab (an empty list means no cue is selected). */
  setCues: (cuelistId: string, cueIds: readonly string[]): void => {
    const next: EditSource = { kind: 'cues', cuelistId, cueIds: [...cueIds] };
    if (sameSource(source, next)) return;
    source = next;
    // Choosing another cue (or tab) ends a "Back to Live".
    forcedLive = false;
    emit();
  },
  /** A cuelist tab went away: forget its selection (a no-op when another one is selected now). */
  clearCues: (cuelistId: string): void => {
    if (source.kind === 'cues' && source.cuelistId === cuelistId) {
      source = { kind: 'live' };
      forcedLive = false;
      emit();
    }
  },
  /** One click back to the programmer, whatever is selected; asks the Cuelists panel to follow. */
  backToLive: (): void => {
    liveRequests += 1;
    forcedLive = true;
    emit();
  },
  /** Back to the start (tests, sign-out). */
  reset: (): void => {
    source = { kind: 'live' };
    forcedLive = false;
    state = LIVE;
    for (const l of listeners) l();
  },
  subscribe: (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** React hook: the resolved edit target. */
export function useEditTargetState(): EditTargetState {
  return useSyncExternalStore(editTarget.subscribe, editTarget.get, editTarget.get);
}

/** React hook: how many times "Back to Live" was pressed. */
export function useLiveRequests(): number {
  return useSyncExternalStore(
    editTarget.subscribe,
    editTarget.liveRequests,
    editTarget.liveRequests,
  );
}
