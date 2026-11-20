import { pcoSyncPlan } from '@beacon/core';
import type { CuelistExternalRef, PcoSyncDiff } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useProgramRun } from '../api/program.js';
import { useClient } from '../api/session.js';
import { formatDate, formatDateTime } from '../i18n/format.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { LinkIcon } from '../ui/m8-icons.js';
import { useToast } from '../ui/toast.js';
import { PcoErrorNotice } from './pco-error.js';
import styles from './pco-import.module.css';

/** The name prefix the server gives cues whose Planning Center item is gone but that have work in them. */
export const REMOVED_PREFIX = '(removed) ';

export const isRemovedCue = (name: string): boolean => name.startsWith(REMOVED_PREFIX);

/** "PCO": this cuelist is linked to a Planning Center plan (import / sync). */
export function PcoBadge(props: { externalRef: CuelistExternalRef }) {
  const { t } = useTranslation();
  const { externalRef } = props;
  const synced = externalRef.syncedAt ?? externalRef.importedAt;
  return (
    <span
      className={styles.pcoBadge}
      data-testid="pco-badge"
      title={t('pco.badge.title', { time: formatDateTime(synced) })}
    >
      <LinkIcon size={12} />
      {t('pco.badge.label')}
    </span>
  );
}

const trim = (text: string, max = 80): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/**
 * "Sync with Planning Center": a dry run first, shown as a diff (new cues, renamed cues, notes
 * changed, cues removed from the plan, items that could not get a number), then Apply. Numbers,
 * values, timing and triggers are never touched by a sync.
 */
export function PcoSyncDialog(props: {
  cuelist: { id: string; name: string } | null;
  onClose: () => void;
}) {
  const { cuelist, onClose } = props;
  const { t } = useTranslation();
  const client = useClient();
  const run = useProgramRun();
  const toast = useToast();
  const [diff, setDiff] = useState<PcoSyncDiff | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const cuelistId = cuelist?.id ?? null;

  useEffect(() => {
    if (!cuelistId) return;
    let cancelled = false;
    setDiff(null);
    setFailure(null);
    client
      .command(pcoSyncPlan, { cuelistId, dryRun: true })
      .then((result) => {
        if (!cancelled) setDiff(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) setFailure(error);
      });
    return () => {
      cancelled = true;
    };
  }, [cuelistId, client]);

  const apply = async () => {
    if (!cuelistId) return;
    setBusy(true);
    setFailure(null);
    try {
      const result = await run(pcoSyncPlan, { cuelistId, dryRun: false });
      toast.push({
        kind: 'success',
        message: t('pco.sync.done', {
          added: result.added.length,
          updated: result.updated.length,
          removed: result.removed.length,
        }),
      });
      onClose();
    } catch (error) {
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  const planLabel = diff
    ? [diff.plan.title, diff.plan.date ? formatDate(diff.plan.date) : '']
        .filter(Boolean)
        .join(' · ')
    : '';

  return (
    <Modal
      open={cuelist !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('pco.sync.title', { name: cuelist?.name ?? '' })}
      description={t('pco.sync.intro')}
      wide
      footer={
        <>
          <Button size="touch" onClick={onClose}>
            {diff && !diff.changed ? t('common.done') : t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={busy || !diff || !diff.changed}
            onClick={() => void apply()}
          >
            {busy ? t('pco.sync.applying') : t('pco.sync.apply')}
          </Button>
        </>
      }
    >
      {failure ? <PcoErrorNotice error={failure} onBeforeOpenSettings={onClose} /> : null}
      {!diff && !failure ? <p className={styles.syncSummary}>{t('pco.sync.checking')}</p> : null}
      {diff ? (
        <div className={styles.step} data-testid="pco-sync-diff">
          <p className={styles.syncSummary}>
            {t('pco.sync.comparedWith', { plan: planLabel })}
            {' · '}
            {t('pco.sync.unchanged', { count: diff.unchanged })}
          </p>
          {!diff.changed && diff.skipped.length === 0 ? (
            <p role="status" data-testid="pco-sync-uptodate">
              {t('pco.sync.upToDate')}
            </p>
          ) : null}

          {diff.added.length > 0 ? (
            <section
              className={styles.diffSection}
              aria-label={t('pco.sync.added', { count: diff.added.length })}
            >
              <h3 className={styles.diffTitle}>
                {t('pco.sync.added', { count: diff.added.length })}
              </h3>
              <ul className={styles.diffList}>
                {diff.added.map((cue) => (
                  <li key={cue.itemId} className={styles.diffRow} data-diff="added">
                    <span className={styles.diffHead}>
                      <span className={styles.diffNumber}>{cue.number}</span>
                      {cue.name}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {diff.updated.length > 0 ? (
            <section
              className={styles.diffSection}
              aria-label={t('pco.sync.updated', { count: diff.updated.length })}
            >
              <h3 className={styles.diffTitle}>
                {t('pco.sync.updated', { count: diff.updated.length })}
              </h3>
              <ul className={styles.diffList}>
                {diff.updated.map((cue) => (
                  <li key={cue.cueId} className={styles.diffRow} data-diff="updated">
                    <span className={styles.diffHead}>
                      <span className={styles.diffNumber}>{cue.number}</span>
                    </span>
                    {cue.name ? (
                      <span className={styles.change}>
                        <span>{t('pco.sync.renamed')}</span>
                        <span className={styles.from}>{trim(cue.name.from)}</span>
                        <span aria-hidden="true">→</span>
                        <span className={styles.to}>{trim(cue.name.to)}</span>
                      </span>
                    ) : null}
                    {cue.notes ? (
                      <span className={styles.change}>
                        <span>{t('pco.sync.notesChanged')}</span>
                        {cue.notes.from ? (
                          <span className={styles.from}>{trim(cue.notes.from)}</span>
                        ) : (
                          <span>{t('pco.sync.noNotes')}</span>
                        )}
                        <span aria-hidden="true">→</span>
                        {cue.notes.to ? (
                          <span className={styles.to}>{trim(cue.notes.to)}</span>
                        ) : (
                          <span>{t('pco.sync.noNotes')}</span>
                        )}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {diff.removed.length > 0 ? (
            <section
              className={styles.diffSection}
              aria-label={t('pco.sync.removed', { count: diff.removed.length })}
            >
              <h3 className={styles.diffTitle}>
                {t('pco.sync.removed', { count: diff.removed.length })}
              </h3>
              <ul className={styles.diffList}>
                {diff.removed.map((cue) => (
                  <li key={cue.cueId} className={styles.diffRow} data-diff="removed">
                    <span className={styles.diffHead}>
                      <span className={styles.diffNumber}>{cue.number}</span>
                      {cue.name}
                      <span className={styles.chip} data-action={cue.action}>
                        {cue.action === 'deleted' ? t('pco.sync.deleted') : t('pco.sync.flagged')}
                      </span>
                    </span>
                    <span className={styles.change}>
                      {cue.action === 'deleted'
                        ? t('pco.sync.deletedHint')
                        : t('pco.sync.flaggedHint')}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {diff.skipped.length > 0 ? (
            <section
              className={styles.diffSection}
              aria-label={t('pco.sync.skipped', { count: diff.skipped.length })}
            >
              <h3 className={styles.diffTitle}>
                {t('pco.sync.skipped', { count: diff.skipped.length })}
              </h3>
              <ul className={styles.diffList}>
                {diff.skipped.map((item) => (
                  <li key={item.itemId} className={styles.diffRow} data-diff="skipped">
                    <span className={styles.diffHead}>{item.title}</span>
                    <span className={styles.change}>{t('pco.sync.skippedHint')}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <p className={styles.syncSummary}>{t('pco.sync.keeps')}</p>
        </div>
      ) : null}
    </Modal>
  );
}
