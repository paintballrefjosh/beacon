import type { CueRecord } from '@beacon/core';
import { makeCue } from './program-helpers.js';

export const AI_AT = '2026-03-01T10:30:00.000Z';

/** A review as the server writes it for a cue an AI recorded (`previous` null) or changed. */
export function pendingReview(previous: CueRecord | null, name = 'AI assistant', at = AI_AT) {
  return {
    status: 'pending' as const,
    by: { kind: 'token' as const, id: 'tok-1', displayName: name },
    at,
    previous,
  };
}

/** A cue carrying a pending review. */
export function reviewedCue(
  cuelistId: Parameters<typeof makeCue>[0],
  number: string,
  fields: Partial<CueRecord>,
  previous: CueRecord | null,
  name?: string,
): CueRecord {
  return {
    ...makeCue(cuelistId, number, fields),
    review: pendingReview(previous, name),
  } as CueRecord;
}

export const raw = (value: number) => ({ kind: 'raw' as const, value });
