import { useSyncExternalStore } from 'react';
import type { FixtureChoice } from '../lib/add-fixtures-choice.js';

/**
 * What the Patch page panels tell the "Add fixtures" panel: the fixture type picked in the
 * Library ("Use in patch"), and the address clicked on the universe grid. The form applies a new
 * request each time `rev` changes. The panel also says it is open, so a click on an empty cell of
 * the grid only prefills a form that is there to see it.
 *
 * Module-level like the fixture selection, so pop-out windows (same JS context) share it.
 */
export interface PatchAddRequest {
  rev: number;
  choice: FixtureChoice | null;
  /** Index of the mode to preselect (in the profile's mode list). */
  modeIndex: number | null;
  universe: number | null;
  address: number | null;
}

/** A run of addresses the form will fill, for the grid to outline. */
export interface PreviewRange {
  universe: number;
  start: number;
  end: number;
  /** The name the fixture will get, drawn in its first cell as a pending label. */
  label?: string;
  /** The whole run is unusable (it runs past address 512): outline it as a conflict. */
  bad?: boolean;
}

type Listener = () => void;

const EMPTY: PatchAddRequest = {
  rev: 0,
  choice: null,
  modeIndex: null,
  universe: null,
  address: null,
};

let request: PatchAddRequest = EMPTY;
let ranges: readonly PreviewRange[] = [];
let openCount = 0;
let panelCount = 0;
const listeners = new Set<Listener>();
const emit = () => {
  for (const l of listeners) l();
};

export const patchAddStore = {
  get: (): PatchAddRequest => request,
  /** Pick a fixture type (and mode) for the form. */
  useProfile: (choice: FixtureChoice, modeIndex: number | null = null): void => {
    request = {
      ...request,
      rev: request.rev + 1,
      choice,
      modeIndex,
      universe: null,
      address: null,
    };
    emit();
  },
  /** Prefill the start universe and address. */
  prefillAddress: (universe: number, address: number): void => {
    request = {
      ...request,
      rev: request.rev + 1,
      universe,
      address,
      choice: null,
      modeIndex: null,
    };
    emit();
  },
  /** The form is mounted (call the returned function when it goes away). */
  registerOpen: (kind: 'panel' | 'popup' = 'panel'): (() => void) => {
    openCount += 1;
    if (kind === 'panel') panelCount += 1;
    emit();
    return () => {
      openCount = Math.max(0, openCount - 1);
      if (kind === 'panel') panelCount = Math.max(0, panelCount - 1);
      emit();
    };
  },
  /** An Add fixtures form (the panel or the popup) is on screen. */
  isOpen: (): boolean => openCount > 0,
  /** The Add fixtures panel (not the popup) is on screen. */
  isPanelOpen: (): boolean => panelCount > 0,
  setPreview: (next: readonly PreviewRange[]): void => {
    if (
      next.length === ranges.length &&
      next.every(
        (r, i) =>
          r.universe === ranges[i]?.universe &&
          r.start === ranges[i]?.start &&
          r.end === ranges[i]?.end &&
          r.label === ranges[i]?.label &&
          r.bad === ranges[i]?.bad,
      )
    ) {
      return;
    }
    ranges = Object.freeze([...next]);
    emit();
  },
  getPreview: (): readonly PreviewRange[] => ranges,
  subscribe: (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Forget everything (tests). */
  reset: (): void => {
    request = EMPTY;
    ranges = [];
    openCount = 0;
    panelCount = 0;
    emit();
  },
};

/** The latest request from the Library or the grid. */
export function usePatchAddRequest(): PatchAddRequest {
  return useSyncExternalStore(patchAddStore.subscribe, patchAddStore.get, patchAddStore.get);
}

/** The addresses the open "Add fixtures" panel would fill. */
export function usePatchAddPreview(): readonly PreviewRange[] {
  return useSyncExternalStore(
    patchAddStore.subscribe,
    patchAddStore.getPreview,
    patchAddStore.getPreview,
  );
}

/** Is an "Add fixtures" panel open? */
export function usePatchAddOpen(): boolean {
  return useSyncExternalStore(patchAddStore.subscribe, patchAddStore.isOpen, patchAddStore.isOpen);
}
