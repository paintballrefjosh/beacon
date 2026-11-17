import { useSyncExternalStore } from 'react';
import type { FixtureProfile } from '@beacon/core';

/**
 * What the Profile Editor should open. The Fixture Library sets it ("Edit a copy", "Import"),
 * then focuses the editor panel; the editor consumes it. Module-level so it also works across
 * pop-out windows (same JS context).
 */
export type EditorRequest =
  /** A profile that already lives in the open venue. */
  | { kind: 'venue'; profileId: string; nonce: number }
  /** An unsaved draft, e.g. a copy of a library fixture or a freshly imported file. */
  | { kind: 'draft'; profile: FixtureProfile; note?: string; nonce: number };

let request: EditorRequest | null = null;
let counter = 0;
const listeners = new Set<() => void>();

export const profileEditorRequest = {
  get: (): EditorRequest | null => request,
  openVenueProfile: (profileId: string): void => {
    request = { kind: 'venue', profileId, nonce: ++counter };
    for (const l of listeners) l();
  },
  openDraft: (profile: FixtureProfile, note?: string): void => {
    request = {
      kind: 'draft',
      profile,
      ...(note ? { note } : {}),
      nonce: ++counter,
    };
    for (const l of listeners) l();
  },
  /** The editor took the request; do not replay it when the panel is reopened later. */
  clear: (): void => {
    if (request === null) return;
    request = null;
    for (const l of listeners) l();
  },
  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

export function useProfileEditorRequest(): EditorRequest | null {
  return useSyncExternalStore(
    profileEditorRequest.subscribe,
    profileEditorRequest.get,
    profileEditorRequest.get,
  );
}
