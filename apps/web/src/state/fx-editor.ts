import { useEffect } from 'react';
import type { EffectDraft, EffectTargets } from '../lib/fx-model.js';

/** The registry id of the Effects panel. */
export const EFFECTS_PANEL_ID = 'effects';

/**
 * "Open this effect in the Effects editor." The Programmer's quick-add buttons and its effect
 * list ask for the editor through this tiny module-level store instead of reaching into the
 * Effects panel, which may not be open yet. A request waits for the editor to mount and expires
 * after a few seconds, so an editor opened much later does not load a stale draft.
 */
const EXPIRES_MS = 10_000;

interface EditorRequest {
  draft: EffectDraft;
  /** The programmer effect being edited (apply replaces it), `null` for a new one. */
  editing: boolean;
  /** The fixtures an edited effect plays on (`undefined`: the selection). */
  targets?: EffectTargets | undefined;
  at: number;
}

let pending: EditorRequest | null = null;
const listeners = new Set<() => void>();

export const fxEditorRequest = {
  /** Ask the Effects editor to load `draft`. */
  request(draft: EffectDraft, editing = false, targets?: EffectTargets): void {
    pending = { draft, editing, targets, at: Date.now() };
    for (const listener of [...listeners]) listener();
  },
  /** Take the pending request (once), or `null`. */
  take(): Omit<EditorRequest, 'at'> | null {
    const request = pending;
    pending = null;
    if (!request || Date.now() - request.at >= EXPIRES_MS) return null;
    return { draft: request.draft, editing: request.editing, targets: request.targets };
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Called by the Effects panel: load requests made before or after it mounted. */
export function useFxEditorRequest(onRequest: (request: Omit<EditorRequest, 'at'>) => void): void {
  useEffect(() => {
    const take = () => {
      const request = fxEditorRequest.take();
      if (request) onRequest(request);
    };
    take();
    return fxEditorRequest.subscribe(take);
  }, [onRequest]);
}
