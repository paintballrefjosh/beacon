import type { PcoMappingOptions, PcoPlanItem } from '@beacon/core';

/** What a plan item becomes: the cue's name and notes (numbers are decided by the caller). */
export interface CueDraft {
  itemId: string;
  type: PcoPlanItem['type'];
  name: string;
  notes: string | undefined;
}

export interface MappedPlan {
  drafts: CueDraft[];
  skippedHeaders: number;
  skippedPrePost: number;
}

const NAME_MAX = 200;
const NOTES_MAX = 5000;

const FALLBACK_NAMES: Record<PcoPlanItem['type'], string> = {
  song: 'Song',
  header: 'Section',
  media: 'Media',
  item: 'Item',
};

/** The cue name for an item: "— Worship —" for headers, "Title (G)" for songs with `songKey`. */
export function cueNameFor(item: PcoPlanItem, options: Pick<PcoMappingOptions, 'songKey'>): string {
  const title = item.title.trim() || FALLBACK_NAMES[item.type];
  let name = item.type === 'header' ? `— ${title} —` : title;
  if (item.type === 'song' && options.songKey && item.songKey) name = `${name} (${item.songKey})`;
  return name.slice(0, NAME_MAX);
}

/** The cue notes for an item per the `notes` mode; undefined when there is nothing to say. */
export function cueNotesFor(
  item: PcoPlanItem,
  options: Pick<PcoMappingOptions, 'notes' | 'noteCategories'>,
): string | undefined {
  if (options.notes === 'none') return undefined;
  const parts: string[] = [];
  if (options.notes === 'description' || options.notes === 'both') {
    if (item.description) parts.push(item.description);
  }
  if (options.notes === 'notes' || options.notes === 'both') {
    const wanted = options.noteCategories?.map((c) => c.toLowerCase());
    const lines = item.notes
      .filter((n) => !wanted || wanted.length === 0 || wanted.includes(n.category.toLowerCase()))
      .map((n) => (n.category ? `${n.category}: ${n.text}` : n.text));
    if (lines.length > 0) parts.push(lines.join('\n'));
  }
  const text = parts.join('\n\n').trim();
  return text ? text.slice(0, NOTES_MAX) : undefined;
}

/** Filter the plan's items per the options and describe the cue each one becomes (plan order). */
export function mapPlanItems(
  items: readonly PcoPlanItem[],
  options: PcoMappingOptions,
): MappedPlan {
  const drafts: CueDraft[] = [];
  let skippedHeaders = 0;
  let skippedPrePost = 0;
  for (const item of items) {
    if (!options.includePrePost && item.servicePosition !== 'during') {
      skippedPrePost++;
      continue;
    }
    if (!options.includeHeaders && item.type === 'header') {
      skippedHeaders++;
      continue;
    }
    drafts.push({
      itemId: item.id,
      type: item.type,
      name: cueNameFor(item, options),
      notes: cueNotesFor(item, options),
    });
  }
  return { drafts, skippedHeaders, skippedPrePost };
}
