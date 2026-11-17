import { BeaconError } from '@beacon/core';
import { z } from 'zod';
import type { T } from '../i18n/index.js';
import { errorMessage } from './errors.js';

const overlapSchema = z.object({
  universe: z.number().int(),
  from: z.number().int(),
  to: z.number().int(),
  fixtures: z.array(
    z.object({ id: z.string(), number: z.number().nullable(), name: z.string().nullable() }),
  ),
});
export type OverlapDetail = z.infer<typeof overlapSchema>;

/** A command failure ready to show: a headline, optional detail lines and overlap data. */
export interface DescribedError {
  message: string;
  details: string[];
  /** Present when the patch was refused because fixtures overlap (retry with double-patch). */
  overlaps: OverlapDetail[] | null;
}

function pathText(path: readonly (string | number)[]): string {
  return path.map((part) => (typeof part === 'number' ? `#${part + 1}` : part)).join(' › ');
}

const pad = (n: number) => String(n).padStart(3, '0');

/** One line describing an overlap, e.g. `101 Front 1 and 102 Front 2 overlap at 1.005–008`. */
export function overlapLine(overlap: OverlapDetail, t: T): string {
  const [a, b] = overlap.fixtures;
  const label = (f: typeof a) => (f ? `${f.number ?? '?'} ${f.name ?? ''}`.trim() : '?');
  const range =
    overlap.from === overlap.to
      ? `${overlap.universe}.${pad(overlap.from)}`
      : `${overlap.universe}.${pad(overlap.from)}–${pad(overlap.to)}`;
  return t('rig.overlapLine', { a: label(a), b: label(b), range });
}

function parseOverlaps(value: unknown): OverlapDetail[] | null {
  const parsed = z.array(overlapSchema).safeParse(value);
  return parsed.success && parsed.data.length > 0 ? parsed.data : null;
}

export function describeError(t: T, error: unknown): DescribedError {
  const overlaps = BeaconError.is(error) ? parseOverlaps(error.details?.['overlaps']) : null;
  const details: string[] = [];
  if (overlaps) {
    for (const o of overlaps.slice(0, 8)) details.push(overlapLine(o, t));
    if (overlaps.length > 8) details.push(t('rig.andMore', { count: overlaps.length - 8 }));
  } else if (BeaconError.is(error) && error.issues && error.issues.length > 0) {
    for (const issue of error.issues.slice(0, 8)) {
      const where = pathText(issue.path);
      details.push(where ? `${where}: ${issue.message}` : issue.message);
    }
  }
  return {
    message: overlaps ? t('rig.overlapRefused') : errorMessage(t, error),
    details,
    overlaps,
  };
}
