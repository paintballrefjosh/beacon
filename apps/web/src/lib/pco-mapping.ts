import type { PcoMappingOptions, PcoPlanItem } from '@beacon/core';

// A client-side copy of how `pco.importPlan` turns plan items into cues (apps/server:
// integrations/pco/plan-mapping.ts), so the wizard can preview what an import would create
// while the options change. The server stays the source of truth: the preview is only a guide.

export interface CuePreview {
  itemId: string;
  type: PcoPlanItem['type'];
  name: string;
  notes: string | undefined;
  number: string;
  /** Where the item sits in the service (pre-service, the service itself or post-service). */
  servicePosition: PcoPlanItem['servicePosition'];
  lengthSec: number;
}

export interface PlanPreview {
  cues: CuePreview[];
  skippedHeaders: number;
  skippedPrePost: number;
}

const FALLBACK_NAMES: Record<PcoPlanItem['type'], string> = {
  song: 'Song',
  header: 'Section',
  media: 'Media',
  item: 'Item',
};

export function previewName(item: PcoPlanItem, songKey: boolean): string {
  const title = item.title.trim() || FALLBACK_NAMES[item.type];
  let name = item.type === 'header' ? `— ${title} —` : title;
  if (item.type === 'song' && songKey && item.songKey) name = `${name} (${item.songKey})`;
  return name.slice(0, 200);
}

export function previewNotes(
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
  return text ? text.slice(0, 5000) : undefined;
}

/** `start`, `start + step`, ... as cue numbers (at most two decimals). */
export function sequenceNumbers(count: number, start: number, step: number): string[] {
  const startH = Math.round(start * 100);
  const stepH = Math.round(step * 100);
  return Array.from({ length: count }, (_, i) => String((startH + i * stepH) / 100));
}

/** What importing `items` with these options would create, in plan order. */
export function previewPlan(
  items: readonly PcoPlanItem[],
  options: PcoMappingOptions,
  numbering: { start: number; step: number },
): PlanPreview {
  let skippedHeaders = 0;
  let skippedPrePost = 0;
  const kept: PcoPlanItem[] = [];
  for (const item of items) {
    if (!options.includePrePost && item.servicePosition !== 'during') {
      skippedPrePost++;
    } else if (!options.includeHeaders && item.type === 'header') {
      skippedHeaders++;
    } else {
      kept.push(item);
    }
  }
  const numbers = sequenceNumbers(kept.length, numbering.start, numbering.step);
  return {
    skippedHeaders,
    skippedPrePost,
    cues: kept.map((item, i) => ({
      itemId: item.id,
      type: item.type,
      name: previewName(item, options.songKey),
      notes: previewNotes(item, options),
      number: numbers[i] ?? '',
      servicePosition: item.servicePosition,
      lengthSec: item.length,
    })),
  };
}

/** The note categories used by a plan's items (for the category filter), sorted. */
export function noteCategories(items: readonly PcoPlanItem[]): string[] {
  const seen = new Map<string, string>();
  for (const item of items) {
    for (const note of item.notes) {
      const key = note.category.toLowerCase();
      if (note.category && !seen.has(key)) seen.set(key, note.category);
    }
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/** "4:30" or "1:02:03" for a length in seconds; empty for 0. */
export function formatLength(seconds: number): string {
  const total = Math.round(seconds);
  if (total <= 0) return '';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
