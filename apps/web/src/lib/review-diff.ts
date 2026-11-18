import type { AttributeValue, Cue } from '@beacon/core';
import { formatSeconds, triggerWait } from './cue-format.js';

/** What changed in one attribute of one fixture. `null` = the cue had no value for it. */
export interface ValueChange {
  fixtureId: string;
  /** Attribute key as stored (`Dimmer`, `ColorAdd_R.3`). */
  key: string;
  before: AttributeValue | null;
  after: AttributeValue | null;
  kind: 'added' | 'removed' | 'changed';
}

export type FieldName =
  | 'name'
  | 'notes'
  | 'mode'
  | 'fadeIn'
  | 'fadeOut'
  | 'delayIn'
  | 'delayOut'
  | 'trigger'
  | 'link'
  | 'mark'
  | 'effects';

/** A non-value setting of the cue that changed (timing, name, trigger, ...). */
export interface FieldChange {
  field: FieldName;
  /** Display text; `mode` and `trigger` carry the raw kind (`tracking`, `follow 2`) instead. */
  before: string;
  after: string;
}

export interface CueDiff {
  /** The AI made this cue: there is nothing to compare with, `values` is its whole look. */
  isNew: boolean;
  values: ValueChange[];
  fields: FieldChange[];
}

/** Same value? Compared by content, so key order never matters. */
export function sameValue(a: AttributeValue | null, b: AttributeValue | null): boolean {
  if (a === null || b === null) return a === b;
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const triggerText = (cue: Pick<Cue, 'trigger'>): string => {
  const wait = triggerWait(cue.trigger);
  return wait === null ? cue.trigger.kind : `${cue.trigger.kind} ${formatSeconds(wait)}`;
};

/** The settings (everything but the fixture values) compared between two cues. */
function fieldChanges(before: Cue, after: Cue): FieldChange[] {
  const candidates: [FieldName, string, string][] = [
    ['name', before.name, after.name],
    ['notes', before.notes ?? '', after.notes ?? ''],
    ['mode', before.mode, after.mode],
    ['fadeIn', formatSeconds(before.timing.fadeInSec), formatSeconds(after.timing.fadeInSec)],
    ['fadeOut', formatSeconds(before.timing.fadeOutSec), formatSeconds(after.timing.fadeOutSec)],
    ['delayIn', formatSeconds(before.timing.delayInSec), formatSeconds(after.timing.delayInSec)],
    ['delayOut', formatSeconds(before.timing.delayOutSec), formatSeconds(after.timing.delayOutSec)],
    ['trigger', triggerText(before), triggerText(after)],
    ['link', before.link?.cueId ?? '', after.link?.cueId ?? ''],
    ['mark', String(before.markEnabled), String(after.markEnabled)],
    ['effects', canonical(before.effects), canonical(after.effects)],
  ];
  return candidates
    .filter(([, was, now]) => was !== now)
    .map(([field, was, now]) =>
      // Effects are shown as a count: their content is not readable as one line.
      field === 'effects'
        ? { field, before: String(before.effects.length), after: String(after.effects.length) }
        : { field, before: was, after: now },
    );
}

/**
 * What an AI changed in a cue: per fixture and attribute, the value before and after, plus
 * changed settings. With no `previous` (the AI created the cue) every value is "added", so the
 * view shows the full look.
 */
export function diffCues(previous: Cue | null, current: Cue): CueDiff {
  const values: ValueChange[] = [];
  const before: Record<string, Record<string, AttributeValue>> = previous?.values ?? {};
  const after: Record<string, Record<string, AttributeValue>> = current.values;
  const fixtureIds = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const fixtureId of fixtureIds) {
    const was = before[fixtureId] ?? {};
    const now = after[fixtureId] ?? {};
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
      const b = was[key] ?? null;
      const a = now[key] ?? null;
      if (sameValue(b, a)) continue;
      values.push({
        fixtureId,
        key,
        before: b,
        after: a,
        kind: b === null ? 'added' : a === null ? 'removed' : 'changed',
      });
    }
  }
  return {
    isNew: previous === null,
    values,
    fields: previous ? fieldChanges(previous, current) : [],
  };
}
