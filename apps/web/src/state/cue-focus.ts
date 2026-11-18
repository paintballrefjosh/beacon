import { useSyncExternalStore } from 'react';

/**
 * The cuelist and cue the workspace is "looking at". The Cuelists pool, Cue Sheet and Cue Editor
 * all follow it, and later the 2D Plan's Preview mode does too (SPEC §5.4: selecting a cue in
 * any cuelist or cue sheet renders that cue's look). Like the fixture selection it is a
 * module-level store, so pop-out windows share it.
 *
 * `cueId` is only meaningful together with `cuelistId`: moving to another cuelist forgets the cue.
 */
export interface CueFocus {
  cuelistId: string | null;
  cueId: string | null;
}

type Listener = () => void;

const NONE: CueFocus = Object.freeze({ cuelistId: null, cueId: null });

let focus: CueFocus = NONE;
const listeners = new Set<Listener>();

function emit(next: CueFocus): void {
  if (next.cuelistId === focus.cuelistId && next.cueId === focus.cueId) return;
  focus = next.cuelistId === null && next.cueId === null ? NONE : Object.freeze({ ...next });
  for (const l of listeners) l();
}

export const cueFocus = {
  get: (): CueFocus => focus,
  /** Focus a cuelist; the focused cue is kept only when it already belonged to that cuelist. */
  focusCuelist: (cuelistId: string | null): void => {
    emit({
      cuelistId,
      cueId: cuelistId !== null && cuelistId === focus.cuelistId ? focus.cueId : null,
    });
  },
  /** Focus one cue (and therefore its cuelist). */
  focusCue: (cuelistId: string, cueId: string | null): void => {
    emit({ cuelistId, cueId });
  },
  clear: (): void => {
    emit(NONE);
  },
  /** Forget a cuelist that no longer exists. */
  retainCuelists: (existing: ReadonlySet<string>): void => {
    if (focus.cuelistId !== null && !existing.has(focus.cuelistId)) emit(NONE);
  },
  /** Forget a cue of `cuelistId` that no longer exists (the cuelist stays focused). */
  retainCues: (cuelistId: string, existing: ReadonlySet<string>): void => {
    if (focus.cuelistId === cuelistId && focus.cueId !== null && !existing.has(focus.cueId)) {
      emit({ cuelistId, cueId: null });
    }
  },
  subscribe: (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** React hook: the current cue focus. */
export function useCueFocus(): CueFocus {
  return useSyncExternalStore(cueFocus.subscribe, cueFocus.get, cueFocus.get);
}
