import { useSyncExternalStore } from 'react';
import type { FixtureChoice } from '../lib/add-fixtures-choice.js';
import { patchAddStore } from './patch-add.js';

/**
 * The Add fixtures popup: one place that every "add or patch" entry point asks (the Library's
 * Patch fixture button, a double-click on a free address of the universe grid, the Add fixtures
 * buttons). It is a module-level store so the Library, the grid and the toolbar, which are
 * separate panels, reach the same popup. The popup opens prefilled with what the entry point
 * knows (the fixture type and mode, or the universe and address).
 *
 * When the Add fixtures panel is open (it is still there to add from the Add panel menu) the
 * request goes to the panel instead; a popup that is already open follows a new request.
 */
export interface AddFixturesRequest {
  choice?: FixtureChoice | undefined;
  /** Index of the mode to preselect in the profile's mode list. */
  modeIndex?: number | undefined;
  universe?: number | undefined;
  address?: number | undefined;
}

export interface AddFixturesPopupState {
  open: boolean;
  /** Changes with every opening, so the form starts clean each time. */
  rev: number;
  initial: AddFixturesRequest;
}

type Listener = () => void;

let state: AddFixturesPopupState = { open: false, rev: 0, initial: {} };
const listeners = new Set<Listener>();
const emit = () => {
  for (const listener of [...listeners]) listener();
};

const getState = (): AddFixturesPopupState => state;
const subscribe = (listener: Listener): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const addFixturesPopup = {
  get: getState,
  open(initial: AddFixturesRequest = {}): void {
    state = { open: true, rev: state.rev + 1, initial };
    emit();
  },
  close(): void {
    if (!state.open) return;
    state = { ...state, open: false };
    emit();
  },
  subscribe,
  reset(): void {
    state = { open: false, rev: 0, initial: {} };
    emit();
  },
};

/**
 * Ask for the Add fixtures form, prefilled: a fixture type (and mode), a universe and address, or
 * both. Goes to the panel when that is open, to the popup when it already is, and otherwise opens
 * the popup. Returns where it went.
 */
export function openAddFixtures(request: AddFixturesRequest = {}): 'panel' | 'popup' {
  const formOpen = patchAddStore.isOpen();
  if (formOpen) {
    if (request.choice) patchAddStore.useProfile(request.choice, request.modeIndex ?? null);
    if (request.universe !== undefined && request.address !== undefined) {
      patchAddStore.prefillAddress(request.universe, request.address);
    }
    // A popup that is open has just been handed the request through the store, like the panel.
    return patchAddStore.isPanelOpen() ? 'panel' : 'popup';
  }
  addFixturesPopup.open(request);
  return 'popup';
}

export function useAddFixturesPopup(): AddFixturesPopupState {
  return useSyncExternalStore(subscribe, getState, getState);
}
