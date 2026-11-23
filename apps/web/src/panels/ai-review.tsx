import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelist } from '../api/program.js';
import { reviewKey, reviewOf } from '../api/review-model.js';
import type { ReviewItem } from '../api/review-model.js';
import { useReviewActions, useReviews } from '../api/reviews.js';
import { formatDateTime } from '../i18n/format.js';
import { diffCues } from '../lib/review-diff.js';
import { usePreviewCue } from '../lib/preview-cue.js';
import { useWatchChanges } from '../state/change-watch.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../ui/dialog.js';
import { SparkleIcon } from '../ui/program-icons.js';
import panel from '../ui/panel.module.css';
import { definePanel } from './panel-definition.js';
import { ReviewDiff } from './review-ui.js';
import styles from './ai-review.module.css';

/** The pending count on the panel's tab (the workspace renders it next to the title). */
export function AiReviewTabBadge() {
  const { t } = useTranslation();
  const count = useReviews().data?.length ?? 0;
  if (count === 0) return null;
  return (
    <span className={styles.tabBadge} data-testid="ai-review-tab-badge">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{t('aiReview.pendingCount', { count })}</span>
    </span>
  );
}

function Detail({ item }: { item: ReviewItem }) {
  const { t } = useTranslation();
  const cuelist = useCuelist(item.cuelistId);
  const decide = useReviewActions();
  const previewCue = usePreviewCue();
  const [busy, setBusy] = useState(false);
  const cue = cuelist.data?.cues.find((c) => c.id === item.cueId) ?? null;
  const review = reviewOf(cue) ?? item.review;
  const diff = useMemo(() => (cue ? diffCues(review.previous, cue) : null), [cue, review]);
  // The cached cuelist can pre-date the cue that was just recorded (the change event can land
  // while the cuelist is not on screen): ask the server once for the current one.
  const { data: cuelistData, isFetching, refetch } = cuelist;
  const askedFor = useRef<string | null>(null);
  useEffect(() => {
    if (cuelistData && !cue && !isFetching && askedFor.current !== item.cueId) {
      askedFor.current = item.cueId;
      void refetch();
    }
  }, [cuelistData, cue, isFetching, item.cueId, refetch]);
  const isNew = review.previous === null;
  const target = {
    cuelistId: item.cuelistId,
    cueId: item.cueId,
    cueNumber: item.cueNumber,
    isNew,
  };

  const verdict = async (kind: 'approve' | 'reject') => {
    setBusy(true);
    try {
      await decide(kind, [target]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.detail} data-testid="review-detail">
      <header className={styles.detailHead}>
        <h2 className={styles.detailTitle}>
          {t('aiReview.cueTitle', {
            number: item.cueNumber,
            name: item.cueName || t('cueEditor.unnamed'),
          })}
        </h2>
        <p className={styles.detailMeta}>
          {t('aiReview.meta', {
            cuelist: `${item.cuelistNumber} ${item.cuelistName}`,
            name: review.by.displayName,
            time: formatDateTime(review.at),
          })}
        </p>
        <div className={styles.detailActions}>
          <Button onClick={() => previewCue(item.cuelistId, item.cueId)}>
            {t('aiReview.preview')}
          </Button>
          <Button
            variant="primary"
            disabled={busy}
            aria-label={t('aiReview.approveCue', { number: item.cueNumber })}
            onClick={() => void verdict('approve')}
          >
            {t('aiReview.approve')}
          </Button>
          <Button
            variant="danger"
            disabled={busy}
            aria-label={t('aiReview.rejectCue', { number: item.cueNumber })}
            title={isNew ? t('aiReview.rejectNewHint') : t('aiReview.rejectChangedHint')}
            onClick={() => void verdict('reject')}
          >
            {t('aiReview.reject')}
          </Button>
        </div>
      </header>
      {cuelist.isError ? (
        <p role="alert">{t('errors.loadFailed')}</p>
      ) : diff ? (
        <ReviewDiff diff={diff} aiName={review.by.displayName} />
      ) : (
        <p className={panel.muted}>{t('common.loading')}</p>
      )}
    </div>
  );
}

/**
 * AI Review: every cue an AI assistant recorded or changed (through MCP) and that no person has
 * approved yet. Pick one to see what it did, preview it in the 2D plan, then approve or reject.
 * Nothing here touches the live output.
 */
function AiReviewPanel() {
  const { t } = useTranslation();
  const reviews = useReviews();
  const decide = useReviewActions();
  const focus = useCueFocus();
  const [picked, setPicked] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  useWatchChanges({ entity: 'cue', cuelistId: null });

  const items = reviews.data ?? [];
  // A cue picked in the Cue Sheet (or anywhere else) that waits for review is shown here too.
  useEffect(() => {
    const match = (reviews.data ?? []).find(
      (item) => item.cuelistId === focus.cuelistId && item.cueId === focus.cueId,
    );
    if (match) setPicked(reviewKey(match));
  }, [focus.cuelistId, focus.cueId, reviews.data]);

  const selected = items.find((item) => reviewKey(item) === picked) ?? items[0] ?? null;

  const pick = (item: ReviewItem) => {
    setPicked(reviewKey(item));
    cueFocus.focusCue(item.cuelistId, item.cueId);
  };

  const approveAll = async () => {
    setBusy(true);
    try {
      if (await decide('approve', items)) setConfirmAll(false);
    } finally {
      setBusy(false);
    }
  };

  let body;
  if (reviews.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (reviews.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (items.length === 0) {
    body = (
      <div className={panel.empty} data-testid="review-empty">
        <p className={styles.emptyTitle}>{t('aiReview.emptyTitle')}</p>
        <p>{t('aiReview.emptyBody')}</p>
      </div>
    );
  } else {
    body = (
      <div className={styles.layout}>
        <ul className={styles.list} aria-label={t('aiReview.listLabel')}>
          {items.map((item) => {
            const key = reviewKey(item);
            const isSelected = selected !== null && reviewKey(selected) === key;
            return (
              <li key={key}>
                <button
                  type="button"
                  className={`${styles.item} ${isSelected ? styles.selected : ''}`}
                  aria-pressed={isSelected}
                  data-cue={item.cueNumber}
                  onClick={() => pick(item)}
                >
                  <span className={styles.itemTitle}>
                    <strong>{t('aiReview.cueShort', { number: item.cueNumber })}</strong>
                    <span className={styles.itemName}>{item.cueName}</span>
                    <span
                      className={styles.kind}
                      data-kind={item.review.previous ? 'changed' : 'new'}
                    >
                      {item.review.previous ? t('aiReview.kindChanged') : t('aiReview.kindNew')}
                    </span>
                  </span>
                  <span className={styles.itemMeta}>
                    {t('aiReview.itemMeta', {
                      cuelist: `${item.cuelistNumber} ${item.cuelistName}`,
                      name: item.review.by.displayName,
                      time: formatDateTime(item.review.at),
                    })}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {selected ? <Detail key={reviewKey(selected)} item={selected} /> : null}
      </div>
    );
  }

  return (
    <div className={panel.root}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('aiReview.toolbar')}>
        <p className={styles.summary} role="status">
          {items.length > 0
            ? t('aiReview.pendingCount', { count: items.length })
            : t('aiReview.nonePending')}
        </p>
        <span className={panel.spacer} />
        <Button
          variant="primary"
          disabled={items.length === 0 || busy}
          onClick={() => setConfirmAll(true)}
        >
          {t('aiReview.approveAll', { count: items.length })}
        </Button>
      </div>
      {body}
      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title={t('aiReview.approveAllTitle', { count: items.length })}
        message={t('aiReview.approveAllMessage', { count: items.length })}
        confirmLabel={t('aiReview.approveAllConfirm', { count: items.length })}
        busy={busy}
        onConfirm={() => void approveAll()}
      />
    </div>
  );
}

export const aiReviewPanel = definePanel({
  id: 'aiReview',
  titleKey: 'aiReview.panelTitle',
  descriptionKey: 'aiReview.panelDescription',
  icon: SparkleIcon,
  component: AiReviewPanel,
  permission: 'program.edit',
  singleton: true,
  tabBadge: AiReviewTabBadge,
});
