/** The slice of a cuelist with cues that reference counting needs. */
export interface CuelistValues {
  id: string;
  cues: readonly {
    id: string;
    values: Readonly<
      Record<string, Readonly<Record<string, { kind: string; presetId?: string | undefined }>>>
    >;
  }[];
}

export interface PresetReferenceCount {
  /** Cues with at least one reference. */
  cues: number;
  /** Cuelists those cues belong to. */
  cuelists: number;
  /** Individual fixture/attribute entries. */
  entries: number;
}

/** How many cue values reference a preset (client-side count, for the delete dialog). */
export function countPresetReferences(
  cuelists: readonly CuelistValues[],
  presetId: string,
): PresetReferenceCount {
  let cues = 0;
  let entries = 0;
  const lists = new Set<string>();
  for (const list of cuelists) {
    for (const cue of list.cues) {
      let here = 0;
      for (const attrs of Object.values(cue.values)) {
        for (const value of Object.values(attrs)) {
          if (value.kind === 'preset' && value.presetId === presetId) here++;
        }
      }
      if (here > 0) {
        cues++;
        entries += here;
        lists.add(list.id);
      }
    }
  }
  return { cues, cuelists: lists.size, entries };
}
