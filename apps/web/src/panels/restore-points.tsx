import { snapshotRestore } from '@beacon/core';
import type { Snapshot } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useCan } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { formatDateTime, formatWeekdayTime } from '../i18n/format.js';
import { headlineKind, latestServicePoint } from '../lib/restore-points.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../ui/dialog.js';
import controls from '../ui/controls.module.css';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import styles from './restore-points.module.css';

/**
 * How a snapshot reads in lists: the automatic ones are named from why they were taken (in the
 * viewer's own time zone, not the server's), the others by the name they were given.
 */
export function snapshotLabel(t: TFunction, snapshot: Snapshot): string {
  if (snapshot.reason === 'service') {
    return t('restorePoints.beforeService', { when: formatWeekdayTime(snapshot.createdAt) });
  }
  if (snapshot.reason === 'import') return t('restorePoints.beforeImport');
  return snapshot.name;
}

/**
 * Restoring a snapshot: `request(snapshot)` opens the confirmation (what is lost, that the show
 * is saved first); `dialog` is that confirmation, to be rendered once by the panel.
 */
export function useRestoreDialog(refresh: readonly (readonly string[])[]) {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [target, setTarget] = useState<Snapshot | null>(null);

  const restore = useCommand(snapshotRestore, {
    invalidate: refresh,
    onSuccess: ({ snapshot, safetySnapshot }) => {
      setTarget(null);
      toast.push({
        kind: 'success',
        message: t('restorePoints.restored', {
          name: snapshotLabel(t, snapshot),
          saved: safetySnapshot.name,
        }),
      });
      // The show's data was replaced: everything on screen that came from it is stale.
      void queryClient.invalidateQueries();
    },
  });

  const dialog = (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(next) => !next && setTarget(null)}
      title={t('restorePoints.confirmTitle', { name: target ? snapshotLabel(t, target) : '' })}
      message={t('restorePoints.confirmMessage', {
        when: target ? formatDateTime(target.createdAt) : '',
      })}
      confirmLabel={t('restorePoints.confirm')}
      danger
      busy={restore.isPending}
      onConfirm={() => target && restore.mutate({ snapshotId: target.id })}
    />
  );
  return { request: setTarget, dialog };
}

/**
 * "Restore to before this morning": the most recent "before service" restore point of the open
 * show, first thing in the Shows panel. Renders nothing when there is none.
 */
export function RestoreFeatured({
  showId,
  snapshots,
  request,
}: {
  showId: string | null;
  snapshots: readonly Snapshot[];
  request: (snapshot: Snapshot) => void;
}) {
  const { t } = useTranslation();
  const canRestore = useCan()('show.manage');
  const featured = latestServicePoint(snapshots, showId);
  if (!featured) return null;
  const kind = headlineKind(featured.createdAt, new Date());
  const headline =
    kind === 'earlier'
      ? t('restorePoints.headline.earlier', { when: formatWeekdayTime(featured.createdAt) })
      : t(`restorePoints.headline.${kind}`);
  return (
    <div
      className={styles.featured}
      role="group"
      aria-label={t('restorePoints.featuredLabel')}
      data-testid="restore-featured"
    >
      <h2 className={styles.headline}>{headline}</h2>
      <p className={styles.text}>
        {t('restorePoints.featuredText', { when: formatWeekdayTime(featured.createdAt) })}
      </p>
      {canRestore ? (
        <Button size="touch" variant="primary" onClick={() => request(featured)}>
          {headline}
        </Button>
      ) : (
        <p className={styles.note}>{t('restorePoints.needsAdmin')}</p>
      )}
    </div>
  );
}

/** Every snapshot of the open show, newest first, each with a Restore button (`show.manage`). */
export function SnapshotList({
  showId,
  snapshots,
  request,
}: {
  showId: string | null;
  snapshots: readonly Snapshot[];
  request: (snapshot: Snapshot) => void;
}) {
  const { t } = useTranslation();
  const canRestore = useCan()('show.manage');
  const mine = snapshots.filter((snapshot) => snapshot.showId === showId);
  return (
    <section className={panel.section} aria-labelledby="snapshots-title">
      <h2 id="snapshots-title" className={panel.sectionTitle}>
        {t('shows.snapshots')}
      </h2>
      {mine.length === 0 ? (
        <p className={panel.muted}>{t('shows.noSnapshots')}</p>
      ) : (
        <table className={panel.table} data-testid="snapshot-list">
          <thead>
            <tr>
              <th scope="col">{t('shows.snapshotColName')}</th>
              <th scope="col">{t('shows.snapshotTaken')}</th>
              <th scope="col">{t('shows.snapshotKind')}</th>
              <th scope="col">
                <span className="sr-only">{t('common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {mine.map((snapshot) => (
              <tr key={snapshot.id}>
                <td>
                  <strong>{snapshotLabel(t, snapshot)}</strong>
                </td>
                <td>{formatDateTime(snapshot.createdAt)}</td>
                <td>
                  <span className={controls.badge}>
                    {snapshot.kind === 'auto'
                      ? t('restorePoints.kindAuto')
                      : t('restorePoints.kindManual')}
                  </span>
                </td>
                <td>
                  {canRestore ? (
                    <div className={panel.actions}>
                      <Button
                        aria-label={t('restorePoints.restoreLabel', {
                          name: snapshotLabel(t, snapshot),
                        })}
                        onClick={() => request(snapshot)}
                      >
                        {t('restorePoints.restore')}
                      </Button>
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
