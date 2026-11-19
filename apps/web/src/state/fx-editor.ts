import { useEffect } from 'react';
import type { EffectDraft } from '../lib/fx-model.js';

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
  at: number;
}

let pending: EditorRequest | null = null;
const listeners = new Set<() => void>();

export const fxEditorRequest = {
  /** Ask the Effects editor to load `draft`. */
  request(draft: EffectDraft, editing = false): void {
    pending = { draft, editing, at: Date.now() };
    for (const listener of [...listeners]) listener();
  },
  /** Take the pending request (once), or `null`. */
  take(): { draft: EffectDraft; editing: boolean } | null {
    const request = pending;
    pending = null;
    if (!request || Date.now() - request.at >= EXPIRES_MS) return null;
    return { draft: request.draft, editing: request.editing };
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Called by the Effects panel: load requests made before or after it mounted. */
export function useFxEditorRequest(
  onRequest: (request: { draft: EffectDraft; editing: boolean }) => void,
): void {
  useEffect(() => {
    const take = () => {
      const request = fxEditorRequest.take();
      if (request) onRequest(request);
    };
    take();
    return fxEditorRequest.subscribe(take);
  }, [onRequest]);
}
