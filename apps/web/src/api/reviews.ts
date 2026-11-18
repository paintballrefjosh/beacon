import { BeaconError } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { queryKeys } from '../lib/changes.js';
import { errorMessage } from '../lib/errors.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { useProgramRun } from './program.js';
import { cueApprove, cueReject, reviewsResponseSchema } from './review-model.js';
import type { ReviewItem } from './review-model.js';
import { useCan, useClient } from './session.js';

const retryReviews = (count: number, error: unknown): boolean =>
  !(
    BeaconError.is(error) &&
    ['CONFLICT', 'FORBIDDEN', 'NOT_FOUND', 'UNAUTHORIZED'].includes(error.code)
  ) && count < 2;

/** Every pending AI change in the open show (`GET /reviews`), oldest first. */
export function useReviews() {
  const client = useClient();
  const can = useCan();
  return useQuery({
    queryKey: queryKeys.reviews,
    queryFn: async (): Promise<ReviewItem[]> => {
      const { items } = await client.request('GET', '/reviews', { schema: reviewsResponseSchema });
      return items
        .filter((item) => item.review.status === 'pending')
        .sort((a, b) => a.review.at.localeCompare(b.review.at));
    },
    enabled: can('program.edit'),
    retry: retryReviews,
  });
}

/** How many AI changes wait for review (0 while loading or when the server has no reviews). */
export function usePendingCount(): number {
  return useReviews().data?.length ?? 0;
}

export type ReviewVerdict = 'approve' | 'reject';

/** A cue a verdict applies to; `cueNumber` and `isNew` only make the confirmation toast precise. */
export interface ReviewTarget {
  cuelistId: string;
  cueId: string;
  cueNumber?: string;
  /** The AI created this cue (rejecting it deletes the cue). */
  isNew?: boolean;
}

/**
 * Approve or reject AI changes. Cues of several cuelists go out as one command per cuelist.
 * Resolves `true` when everything went through (a brief toast says what happened); a failure
 * is shown as an error toast.
 */
export function useReviewActions() {
  const { t } = useTranslation();
  const toast = useToast();
  const run = useProgramRun();
  return useCallback(
    async (verdict: ReviewVerdict, targets: readonly ReviewTarget[]): Promise<boolean> => {
      const byCuelist = new Map<string, string[]>();
      for (const target of targets) {
        byCuelist.set(target.cuelistId, [...(byCuelist.get(target.cuelistId) ?? []), target.cueId]);
      }
      try {
        for (const [cuelistId, cueIds] of byCuelist) {
          await run(verdict === 'approve' ? cueApprove : cueReject, { cuelistId, cueIds });
        }
      } catch (error) {
        toast.push({ kind: 'error', message: errorMessage(t, error) });
        return false;
      }
      const only = targets.length === 1 ? targets[0] : undefined;
      const number = only?.cueNumber;
      const message =
        number === undefined || only === undefined
          ? t(`aiReview.done.${verdict}Many`, { count: targets.length })
          : verdict === 'approve'
            ? t('aiReview.done.approve', { number })
            : only.isNew
              ? t('aiReview.done.rejectNew', { number })
              : t('aiReview.done.rejectChanged', { number });
      toast.push({ kind: 'success', message, durationMs: BRIEF_TOAST_MS });
      return true;
    },
    [run, toast, t],
  );
}
