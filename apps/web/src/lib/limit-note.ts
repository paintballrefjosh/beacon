import type { LimitHit, LimitNotice } from '@beacon/core';
import type { T } from '../i18n/index.js';
import { formatPercent } from './cue-format.js';

/** A level as text: `80%`. */
export const levelText = (level: number): string => `${formatPercent(level)}%`;

export interface LimitNote {
  /** Repeats of the same note during one drag are shown once. `null`: always show it. */
  key: string | null;
  kind: 'info' | 'warning';
  message: string;
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];

/**
 * What to tell a person after a limit changed what they did (docs/design/limits.md §4): the limit,
 * why it exists, and which preset the lights were unlinked from. Refusals are not here, because
 * the failed command already says so.
 */
export function limitNotes(
  t: T,
  notice: LimitNotice,
  presetName: (id: string) => string | null,
): LimitNote[] {
  const notes: LimitNote[] = [];
  const by = notice.by ? `${notice.by}: ` : '';
  const why = (hits: readonly LimitHit[]): string => {
    const texts = unique(hits.flatMap((hit) => (hit.notes ? [hit.notes] : [])));
    return texts.length > 0 ? ` ${texts.join(' ')}` : '';
  };
  const namesOf = (hits: readonly LimitHit[]) => unique(hits.map((hit) => hit.ruleName)).join(', ');
  const levelsOf = (hits: readonly LimitHit[]) =>
    unique(hits.map((hit) => levelText(hit.allowed ?? 0))).join(' / ');
  const lightsOf = (hits: readonly LimitHit[]) =>
    new Set(hits.flatMap((hit) => (hit.fixtureId ? [hit.fixtureId] : []))).size;

  const clamped = notice.hits.filter((hit) => hit.outcome === 'clamped');
  for (const presetId of unique(clamped.flatMap((hit) => (hit.presetId ? [hit.presetId] : [])))) {
    const hits = clamped.filter((hit) => hit.presetId === presetId);
    notes.push({
      key: null,
      kind: 'warning',
      message:
        by +
        t('limits.note.unlinked', {
          count: lightsOf(hits),
          preset: presetName(presetId) ?? t('limits.note.aPreset'),
          rule: namesOf(hits),
          level: levelsOf(hits),
        }) +
        why(hits),
    });
  }
  const held = clamped.filter((hit) => !hit.presetId);
  if (held.length > 0) {
    const lights = lightsOf(held);
    notes.push({
      key: `clamped|${unique(held.map((hit) => hit.ruleId)).join()}|${levelsOf(held)}`,
      kind: 'warning',
      message:
        by +
        (lights === 0
          ? t('limits.note.master', { name: namesOf(held), level: levelsOf(held) })
          : t('limits.note.clamped', {
              count: lights,
              rule: namesOf(held),
              level: levelsOf(held),
            })) +
        why(held),
    });
  }
  const kept = notice.hits.filter((hit) => hit.outcome === 'kept');
  for (const ruleId of unique(kept.map((hit) => hit.ruleId))) {
    const hits = kept.filter((hit) => hit.ruleId === ruleId);
    const constraint = hits[0]?.constraint;
    const values = {
      count: lightsOf(hits),
      rule: namesOf(hits),
      only: hits[0]?.only?.join(', ') ?? '',
      found: unique(hits.flatMap((hit) => (hit.found ? [hit.found] : []))).join(', '),
    };
    notes.push({
      key: `kept|${ruleId}`,
      kind: 'warning',
      message:
        by +
        (constraint === 'colors'
          ? t('limits.note.color', values)
          : constraint === 'notColors'
            ? t('limits.note.notColor', values)
            : constraint === 'capabilities'
              ? t('limits.note.function', values)
              : t('limits.note.presetsOnly', values)) +
        why(hits),
    });
  }
  const past = notice.hits.filter((hit) => hit.outcome === 'override');
  if (past.length > 0) {
    notes.push({
      key: `override|${unique(past.map((hit) => hit.ruleId)).join()}`,
      kind: 'info',
      message: by + t('limits.note.override', { rule: namesOf(past) }),
    });
  }
  return notes;
}
