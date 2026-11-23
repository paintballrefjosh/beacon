import type { FixtureChoice } from './add-fixtures-choice.js';

/** The drag-and-drop type the Patch page panels exchange (library types and unpatched fixtures). */
export const PATCH_DND_TYPE = 'application/x-beacon-patch';

export type PatchDragPayload =
  { kind: 'fixture'; id: string } | { kind: 'profile'; choice: FixtureChoice; modeIndex: number };

export function writePatchDrag(
  transfer: Pick<DataTransfer, 'setData' | 'effectAllowed'>,
  payload: PatchDragPayload,
): void {
  transfer.setData(PATCH_DND_TYPE, JSON.stringify(payload));
  transfer.effectAllowed = 'copyMove';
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
