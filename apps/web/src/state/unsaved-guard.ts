/**
 * Panels with edits that are not saved yet (Fixture Details stages its edits until Save) register
 * a guard here. Anything that would take the user away from them (switching to another page,
 * closing the panel) asks `confirmLeave` first; the panel itself answers with its own
 * Apply / Discard / Cancel dialog, so the question is asked where the edits are. Module-level, so
 * the workspace (page switcher, panel tabs) and the panels need no wiring between them.
 */
export interface UnsavedGuard {
  /** What owns the edits: the dockview panel id, so closing one panel only asks that panel. */
  owner: string;
  isDirty: () => boolean;
  /**
   * Ask the user what to do with the edits. Resolves `true` when it is fine to leave (the edits
   * were applied or discarded) and `false` when the user wants to stay (or Apply failed).
   */
  confirm: () => Promise<boolean>;
}

const guards = new Set<UnsavedGuard>();

export const unsavedGuards = {
  register(guard: UnsavedGuard): () => void {
    guards.add(guard);
    return () => {
      guards.delete(guard);
    };
  },
  anyDirty(owner?: string): boolean {
    return [...guards].some((g) => (owner === undefined || g.owner === owner) && g.isDirty());
  },
  /** `true` when nothing is unsaved or the user dealt with it; `false` to stay where they are. */
  async confirmLeave(owner?: string): Promise<boolean> {
    for (const guard of [...guards]) {
      if (owner !== undefined && guard.owner !== owner) continue;
      if (!guard.isDirty()) continue;
      if (!(await guard.confirm())) return false;
    }
    return true;
  },
};
