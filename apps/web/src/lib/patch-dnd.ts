import type { FixtureChoice } from './add-fixtures-choice.js';

/** The drag-and-drop type the Patch page panels exchange (library types and unpatched fixtures). */
export const PATCH_DND_TYPE = 'application/x-beacon-patch';

export type PatchDragPayload =
  { kind: 'fixture'; id: string } | { kind: 'profile'; choice: FixtureChoice; modeIndex: number };

/**
 * What the grid needs to show while something is dragged over it. Browsers only expose the
 * types of the dragged data during `dragover` (the data itself is readable on drop), so the
 * drag source says what it is carrying here, in a module-level store (pop-out windows share it,
 * like the other stores) that the grid reads while the drag is over it.
 */
export interface PatchDragInfo {
  /** Channels the dragged fixture takes. */
  footprint: number;
  /** What to call it: a fixture type (`Acme LED Par`) or a fixture (`3 Stage Left`). */
  label: string;
  /** The mode the drop would use; `null` for an unpatched fixture (its mode is already set). */
  modeName: string | null;
  /** The fixture being (re-)addressed, ignored when looking for overlaps. */
  fixtureId?: string;
}

let activeDrag: PatchDragInfo | null = null;
let listening = false;
const dragListeners = new Set<() => void>();

const clearOnEnd = () => {
  patchDragStore.set(null);
};

export const patchDragStore = {
  get: (): PatchDragInfo | null => activeDrag,
  set: (info: PatchDragInfo | null): void => {
    activeDrag = info;
    // The drag ends wherever it is released (dragend fires on the source, bubbling to document).
    if (typeof document !== 'undefined') {
      if (info && !listening) {
        document.addEventListener('dragend', clearOnEnd, true);
        listening = true;
      } else if (!info && listening) {
        document.removeEventListener('dragend', clearOnEnd, true);
        listening = false;
      }
    }
    for (const l of dragListeners) l();
  },
  subscribe: (listener: () => void): (() => void) => {
    dragListeners.add(listener);
    return () => dragListeners.delete(listener);
  },
};

export function writePatchDrag(
  transfer: Pick<DataTransfer, 'setData' | 'effectAllowed'>,
  payload: PatchDragPayload,
  info?: PatchDragInfo,
): void {
  transfer.setData(PATCH_DND_TYPE, JSON.stringify(payload));
  transfer.effectAllowed = 'copyMove';
  patchDragStore.set(info ?? null);
}

/** Is a patch drag being dragged over (only the type is readable before the drop)? */
export function hasPatchDrag(transfer: Pick<DataTransfer, 'types'> | null): boolean {
  return transfer !== null && Array.from(transfer.types).includes(PATCH_DND_TYPE);
}

export function readPatchDrag(
  transfer: Pick<DataTransfer, 'getData'> | null,
): PatchDragPayload | null {
  if (!transfer) return null;
  try {
    const raw = transfer.getData(PATCH_DND_TYPE);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<PatchDragPayload> | null;
    if (value?.kind === 'fixture' && typeof value.id === 'string') {
      return { kind: 'fixture', id: value.id };
    }
    if (value?.kind === 'profile' && value.choice) {
      const choice = value.choice;
      const ok =
        (choice.kind === 'library' && typeof choice.key === 'string') ||
        (choice.kind === 'venue' && typeof choice.profileId === 'string');
      if (ok) {
        return {
          kind: 'profile',
          choice,
          modeIndex: Number.isInteger(value.modeIndex) ? (value.modeIndex as number) : 0,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}
