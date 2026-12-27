import { snapshotDelete, snapshotRestore } from '@beacon/core';
import type { Snapshot } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useCan } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { formatDateTime, formatWeekdayTime } from '../i18n/format.js';
import { queryKeys } from '../lib/changes.js';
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
  if (snapshot.reason === 'auto') {
    return t('restorePoints.autoSave', { when: formatWeekdayTime(snapshot.createdAt) });
  }
  return snapshot.name;
}

/** More Auto-saves than this and the snapshot list starts with them hidden. */
export const COLLAPSE_AUTO_SAVES_ABOVE = 10;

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
  const toast = useToast();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const remove = useCommand(snapshotDelete, {
    invalidate: [queryKeys.snapshots],
    onSuccess: ({ snapshotIds }) => {
      setConfirming(false);
      setTicked(new Set());
      toast.push({
        kind: 'success',
        message: t('restorePoints.deleted', { count: snapshotIds.length }),
      });
    },
  });
  const mine = snapshots.filter((snapshot) => snapshot.showId === showId);
  const autoSaves = mine.filter((snapshot) => snapshot.reason === 'auto').length;
  // A long run of Auto-saves starts collapsed so the other snapshots stay easy to find.
  const [showAutoChoice, setShowAutoChoice] = useState<boolean | null>(null);
  const showAuto = showAutoChoice ?? autoSaves <= COLLAPSE_AUTO_SAVES_ABOVE;
  const visible = showAuto ? mine : mine.filter((snapshot) => snapshot.reason !== 'auto');
  // Only what is on screen: a hidden snapshot is never deleted unseen.
  const chosen = visible.filter((snapshot) => ticked.has(snapshot.id));
  const tick = (ids: readonly string[], on: boolean) =>
    setTicked((now) => {
      const next = new Set(now);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  return (
    <section className={panel.section} aria-labelledby="snapshots-title">
      <h2 id="snapshots-title" className={panel.sectionTitle}>
        {t('shows.snapshots')}
      </h2>
      {autoSaves > 0 ? (
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={showAuto}
            onChange={(event) => setShowAutoChoice(event.target.checked)}
          />
          {t('restorePoints.showAutoSaves', { count: autoSaves })}
        </label>
      ) : null}
      {mine.length === 0 ? (
        <p className={panel.muted}>{t('shows.noSnapshots')}</p>
      ) : (
        <table className={panel.table} data-testid="snapshot-list">
          <thead>
            <tr>
              {canRestore ? (
                <th scope="col">
                  <input
                    type="checkbox"
                    aria-label={t('restorePoints.selectAll')}
                    checked={chosen.length > 0 && chosen.length === visible.length}
                    onChange={(event) =>
                      tick(
                        visible.map((snapshot) => snapshot.id),
                        event.target.checked,
                      )
                    }
                  />
                </th>
              ) : null}
              <th scope="col">{t('shows.snapshotColName')}</th>
              <th scope="col">{t('shows.snapshotTaken')}</th>
              <th scope="col">{t('shows.snapshotKind')}</th>
              <th scope="col">
                <span className="sr-only">{t('common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {visible.map((snapshot) => (
              <tr key={snapshot.id}>
                {canRestore ? (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={t('restorePoints.selectLabel', {
                        name: snapshotLabel(t, snapshot),
                      })}
                      checked={ticked.has(snapshot.id)}
                      onChange={(event) => tick([snapshot.id], event.target.checked)}
                    />
                  </td>
                ) : null}
                <td>
                  <strong>{snapshotLabel(t, snapshot)}</strong>
                </td>
                <td>{formatDateTime(snapshot.createdAt)}</td>
                <td>
                  <span className={controls.badge}>
                    {snapshot.reason === 'auto'
                      ? t('restorePoints.kindAutoSave')
                      : snapshot.kind === 'auto'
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
      {chosen.length > 0 ? (
        <div className={panel.actions}>
          <Button variant="danger" onClick={() => setConfirming(true)}>
            {t('restorePoints.deleteSelected', { count: chosen.length })}
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t('restorePoints.deleteTitle', { count: chosen.length })}
        message={t('restorePoints.deleteMessage')}
        confirmLabel={t('restorePoints.deleteConfirm')}
        danger
        busy={remove.isPending}
        onConfirm={() => remove.mutate({ snapshotIds: chosen.map((snapshot) => snapshot.id) })}
      />
    </section>
  );
}
