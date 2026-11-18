import type { AttributeValue, Fixture, Preset } from '@beacon/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePresets } from '../api/program.js';
import type { Review } from '../api/review-model.js';
import { useReviewActions } from '../api/reviews.js';
import type { ReviewTarget } from '../api/reviews.js';
import { useFixtures } from '../api/rig.js';
import { useCan } from '../api/session.js';
import { formatDateTime } from '../i18n/format.js';
import { formatPercent } from '../lib/cue-format.js';
import { colorIntentHex } from '../lib/program-colors.js';
import type { CueDiff, FieldName } from '../lib/review-diff.js';
import { Button } from '../ui/button.js';
import panel from '../ui/panel.module.css';
import styles from './review.module.css';

/** The small "AI" pill on a cue that waits for review. The tooltip says who and when. */
export function AiBadge({ review, className }: { review: Review; className?: string }) {
  const { t } = useTranslation();
  const title = t(review.previous ? 'aiReview.badge.titleChanged' : 'aiReview.badge.titleNew', {
    name: review.by.displayName,
    time: formatDateTime(review.at),
  });
  return (
    <span
      className={`${styles.badge} ${className ?? ''}`}
      title={title}
      data-testid="ai-badge"
      data-status={review.status}
    >
      <span aria-hidden="true">{t('aiReview.badge.short')}</span>
      <span className="sr-only">{title}</span>
    </span>
  );
}

/** "AI 2" on a cuelist: how many of its cues wait for review. */
export function PendingCountBadge({ count }: { count: number }) {
  const { t } = useTranslation();
  const title = t('aiReview.cuelistPending', { count });
  return (
    <span className={styles.badge} title={title} data-testid="cuelist-ai-badge">
      <span aria-hidden="true">{t('aiReview.badge.shortCount', { count })}</span>
      <span className="sr-only">{title}</span>
    </span>
  );
}

/** Approve / Reject for one cue. Hidden without `program.edit`. */
export function ReviewButtons(props: {
  target: ReviewTarget;
  /** Names the cue in the accessible labels ("Approve Cue 5"). */
  cueNumber: string;
  className?: string;
  /** Called after a successful verdict. */
  onDone?: (verdict: 'approve' | 'reject') => void;
}) {
  const { t } = useTranslation();
  const can = useCan();
  const decide = useReviewActions();
  const [busy, setBusy] = useState(false);
  if (!can('program.edit')) return null;
  const go = async (verdict: 'approve' | 'reject') => {
    setBusy(true);
    try {
      if (await decide(verdict, [props.target])) props.onDone?.(verdict);
    } finally {
      setBusy(false);
    }
  };
  return (
    <span className={`${styles.buttons} ${props.className ?? ''}`}>
      <Button
        variant="primary"
        disabled={busy}
        aria-label={t('aiReview.approveCue', { number: props.cueNumber })}
        onClick={(event) => {
          event.stopPropagation();
          void go('approve');
        }}
      >
        {t('aiReview.approve')}
      </Button>
      <Button
        variant="danger"
        disabled={busy}
        aria-label={t('aiReview.rejectCue', { number: props.cueNumber })}
        onClick={(event) => {
          event.stopPropagation();
          void go('reject');
        }}
      >
        {t('aiReview.reject')}
      </Button>
    </span>
  );
}

function ValueText(props: { value: AttributeValue | null; presets: ReadonlyMap<string, Preset> }) {
  const { t } = useTranslation();
  const { value } = props;
  if (value === null) return <span className={styles.none}>{t('aiReview.diff.none')}</span>;
  switch (value.kind) {
    case 'raw':
      return <span className={styles.mono}>{`${formatPercent(value.value)}%`}</span>;
    case 'capability':
      return (
        <span>
          {value.id}
          {value.value !== undefined ? ` (${formatPercent(value.value)}%)` : ''}
        </span>
      );
    case 'color': {
      const color = colorIntentHex(value.color);
      return (
        <span className={styles.colorValue}>
          <span
            className={styles.swatch}
            style={{ background: color }}
            role="img"
            aria-label={t('cueEditor.swatch', { color })}
          />
          <span className={styles.mono}>{color}</span>
        </span>
      );
    }
    case 'preset': {
      const preset = props.presets.get(value.presetId);
      return preset ? (
        <span>{t('cueEditor.presetChip', { number: preset.number, name: preset.name })}</span>
      ) : (
        <span className={styles.none}>{t('cueEditor.presetMissing')}</span>
      );
    }
  }
}

/** One cue setting as text: modes and triggers are translated, switches say on/off. */
function useFieldText() {
  const { t } = useTranslation();
  return (field: FieldName, raw: string): string => {
    if (field === 'mode') return t(`cueSheet.mode.${raw === 'tracking' ? 'tracking' : 'blocked'}`);
    if (field === 'trigger') {
      const [kind = 'go', wait] = raw.split(' ');
      const name = t(`cueSheet.trigger.${kind === 'follow' || kind === 'wait' ? kind : 'go'}`);
      return wait === undefined ? name : `${name} ${wait} s`;
    }
    if (field === 'mark') return t(raw === 'true' ? 'aiReview.on' : 'aiReview.off');
    if (field === 'link') return raw === '' ? t('aiReview.diff.none') : t('aiReview.linked');
    if (field === 'fadeIn' || field === 'fadeOut' || field === 'delayIn' || field === 'delayOut') {
      return `${raw} s`;
    }
    return raw === '' ? t('aiReview.diff.none') : raw;
  };
}

/**
 * What an AI did to a cue: for a changed cue every fixture attribute with its value before and
 * after (plus changed settings), for a new cue the whole look. Read only.
 */
export function ReviewDiff({ diff, aiName }: { diff: CueDiff; aiName: string }) {
  const { t } = useTranslation();
  const fixtures = useFixtures();
  const presets = usePresets();
  const fieldText = useFieldText();
  const fixtureById = useMemo(
    () => new Map<string, Fixture>((fixtures.data ?? []).map((fixture) => [fixture.id, fixture])),
    [fixtures.data],
  );
  const presetById = useMemo(
    () => new Map((presets.data ?? []).map((preset) => [preset.id, preset])),
    [presets.data],
  );
  const rows = useMemo(
    () =>
      [...diff.values].sort((a, b) => {
        const na = fixtureById.get(a.fixtureId)?.number ?? Number.MAX_SAFE_INTEGER;
        const nb = fixtureById.get(b.fixtureId)?.number ?? Number.MAX_SAFE_INTEGER;
        return na - nb || a.fixtureId.localeCompare(b.fixtureId) || a.key.localeCompare(b.key);
      }),
    [diff.values, fixtureById],
  );

  const nothing = rows.length === 0 && diff.fields.length === 0;
  return (
    <section
      className={styles.diff}
      aria-label={t('aiReview.diff.label')}
      data-testid="review-diff"
    >
      <p className={styles.diffIntro}>
        {diff.isNew
          ? t('aiReview.diff.newIntro', { name: aiName })
          : t('aiReview.diff.changedIntro', { name: aiName })}
      </p>
      {nothing ? <p className={panel.muted}>{t('aiReview.diff.nothing')}</p> : null}
      {rows.length > 0 ? (
        <table className={panel.table}>
          <thead>
            <tr>
              <th scope="col">{t('aiReview.diff.fixture')}</th>
              <th scope="col">{t('aiReview.diff.attribute')}</th>
              {diff.isNew ? null : <th scope="col">{t('aiReview.diff.before')}</th>}
              <th scope="col">
                {diff.isNew ? t('aiReview.diff.value') : t('aiReview.diff.after')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const fixture = fixtureById.get(row.fixtureId);
              return (
                <tr
                  key={`${row.fixtureId}:${row.key}`}
                  data-kind={row.kind}
                  data-attribute={row.key}
                >
                  <td>
                    {fixture ? `${fixture.number} ${fixture.name}` : t('cueEditor.unknownFixture')}
                  </td>
                  <td>{row.key}</td>
                  {diff.isNew ? null : (
                    <td data-column="before">
                      <ValueText value={row.before} presets={presetById} />
                    </td>
                  )}
                  <td data-column="after" className={styles.after}>
                    {row.kind === 'removed' ? (
                      <span className={styles.none}>{t('aiReview.diff.removed')}</span>
                    ) : (
                      <ValueText value={row.after} presets={presetById} />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      {diff.fields.length > 0 ? (
        <table className={panel.table} aria-label={t('aiReview.diff.settings')}>
          <thead>
            <tr>
              <th scope="col">{t('aiReview.diff.setting')}</th>
              <th scope="col">{t('aiReview.diff.before')}</th>
              <th scope="col">{t('aiReview.diff.after')}</th>
            </tr>
          </thead>
          <tbody>
            {diff.fields.map((change) => (
              <tr key={change.field} data-field={change.field}>
                <td>{t(`aiReview.field.${change.field}`)}</td>
                <td>{fieldText(change.field, change.before)}</td>
                <td className={styles.after}>{fieldText(change.field, change.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}
