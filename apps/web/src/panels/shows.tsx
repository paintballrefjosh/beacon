import {
  showCreate,
  showDelete,
  showDuplicate,
  showOpen,
  showRename,
  snapshotCreate,
  venueCreate,
} from '@beacon/core';
import type { Show } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../i18n/format.js';
import { useShows, useSnapshots, useStatus, useVenues } from '../api/queries.js';
import { useCan } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { queryKeys } from '../lib/changes.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog, Modal, PromptDialog } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { ShowsIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { ImportShowDialog } from './import-show-dialog.js';
import { definePanel } from './panel-definition.js';
import { RestoreFeatured, SnapshotList, useRestoreDialog } from './restore-points.js';

type Dialog =
  | { kind: 'create' }
  | { kind: 'import' }
  | { kind: 'rename'; show: Show }
  | { kind: 'duplicate'; show: Show }
  | { kind: 'delete'; show: Show }
  | { kind: 'snapshot' };

const NEW_VENUE = '__new__';

const formatTime = (value: string): string => formatDateTime(value);

function ShowsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const toast = useToast();
  const shows = useShows();
  const venues = useVenues();
  const status = useStatus();
  const snapshots = useSnapshots();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const close = () => setDialog(null);

  const refresh = [queryKeys.shows, queryKeys.venues, queryKeys.status, queryKeys.snapshots];
  const restoreDialog = useRestoreDialog(refresh);
  const open = useCommand(showOpen, {
    invalidate: refresh,
    onSuccess: (show) =>
      toast.push({ kind: 'success', message: t('shows.opened', { name: show.name }) }),
  });
  const rename = useCommand(showRename, { invalidate: refresh, onSuccess: close });
  const duplicate = useCommand(showDuplicate, { invalidate: refresh, onSuccess: close });
  const remove = useCommand(showDelete, { invalidate: refresh, onSuccess: close });
  const snapshot = useCommand(snapshotCreate, {
    invalidate: refresh,
    onSuccess: (created) => {
      close();
      toast.push({ kind: 'success', message: t('shows.snapshotCreated', { name: created.name }) });
    },
  });

  const currentId = status.data?.currentShowId ?? null;
  const venueName = (id: string) => venues.data?.find((venue) => venue.id === id)?.name ?? '—';
  const canManage = can('show.manage');
  // The open show is closed first (every cuelist released), then deleted: that is `force`.
  const deletingOpen = dialog?.kind === 'delete' && dialog.show.id === currentId;
  const currentShow = shows.data?.find((show) => show.id === currentId);

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        {canManage ? (
          <Button variant="primary" onClick={() => setDialog({ kind: 'create' })}>
            {t('shows.new')}
          </Button>
        ) : null}
        {canManage ? (
          <Button onClick={() => setDialog({ kind: 'import' })}>{t('fileMenu.importShow')}</Button>
        ) : null}
        {can('program.edit') ? (
          <Button disabled={!currentShow} onClick={() => setDialog({ kind: 'snapshot' })}>
            {t('shows.snapshot')}
          </Button>
        ) : null}
        <span className={panel.spacer} />
        <span className={panel.muted}>
          {currentShow ? t('shows.current', { name: currentShow.name }) : t('shows.noneOpen')}
        </span>
      </div>

      {currentShow ? (
        <RestoreFeatured
          showId={currentShow.id}
          snapshots={snapshots.data ?? []}
          request={restoreDialog.request}
        />
      ) : null}

      <section className={panel.section} aria-labelledby="shows-title">
        <h2 id="shows-title" className={panel.sectionTitle}>
          {t('shows.title')}
        </h2>
        {shows.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
        {shows.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
        {shows.data && shows.data.length === 0 ? (
          <div className={panel.empty}>{canManage ? t('shows.emptyManage') : t('shows.empty')}</div>
        ) : null}
        {shows.data && shows.data.length > 0 ? (
          <table className={panel.table}>
            <thead>
              <tr>
                <th scope="col">{t('shows.name')}</th>
                <th scope="col">{t('shows.venue')}</th>
                <th scope="col">{t('shows.updated')}</th>
                <th scope="col">
                  <span className="sr-only">{t('common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shows.data.map((show) => {
                const isCurrent = show.id === currentId;
                return (
                  <tr key={show.id} data-testid={`show-row-${show.name}`}>
                    <td>
                      <strong>{show.name}</strong>{' '}
                      {isCurrent ? (
                        <span className={`${controls.badge} ${controls.badgeAccent}`}>
                          {t('shows.openBadge')}
                        </span>
                      ) : null}
                    </td>
                    <td>{venueName(show.venueId)}</td>
                    <td>{formatTime(show.updatedAt)}</td>
                    <td>
                      <div className={panel.actions}>
                        {can('show.open') && !isCurrent ? (
                          <Button
                            disabled={open.isPending}
                            onClick={() => open.mutate({ showId: show.id })}
                          >
                            {t('shows.open')}
                          </Button>
                        ) : null}
                        {canManage ? (
                          <>
                            <Button onClick={() => setDialog({ kind: 'rename', show })}>
                              {t('shows.rename')}
                            </Button>
                            <Button onClick={() => setDialog({ kind: 'duplicate', show })}>
                              {t('shows.duplicate')}
                            </Button>
                            <Button
                              variant="danger"
                              onClick={() => setDialog({ kind: 'delete', show })}
                            >
                              {t('shows.delete')}
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </section>

      <section className={panel.section} aria-labelledby="venues-title">
        <h2 id="venues-title" className={panel.sectionTitle}>
          {t('shows.venues')}
        </h2>
        {venues.data && venues.data.length === 0 ? (
          <p className={panel.muted}>{t('shows.noVenues')}</p>
        ) : null}
        <ul className={panel.muted}>
          {(venues.data ?? []).map((venue) => (
            <li key={venue.id}>{venue.name}</li>
          ))}
        </ul>
      </section>

      {currentShow ? (
        <SnapshotList
          showId={currentShow.id}
          snapshots={snapshots.data ?? []}
          request={restoreDialog.request}
        />
      ) : null}
      {restoreDialog.dialog}

      <CreateShowDialog
        open={dialog?.kind === 'create'}
        onClose={close}
        venues={venues.data ?? []}
        refresh={refresh}
      />
      <ImportShowDialog
        open={dialog?.kind === 'import'}
        venues={venues.data ?? []}
        refresh={refresh}
        onClose={close}
        onOpenShow={(show) => open.mutate({ showId: show.id })}
      />
      <PromptDialog
        open={dialog?.kind === 'rename'}
        onOpenChange={(next) => !next && close()}
        title={t('shows.renameTitle')}
        label={t('shows.name')}
        initialValue={dialog?.kind === 'rename' ? dialog.show.name : ''}
        confirmLabel={t('shows.rename')}
        busy={rename.isPending}
        onSubmit={(name) =>
          dialog?.kind === 'rename' && rename.mutate({ showId: dialog.show.id, name })
        }
      />
      <PromptDialog
        open={dialog?.kind === 'duplicate'}
        onOpenChange={(next) => !next && close()}
        title={t('shows.duplicateTitle')}
        label={t('shows.newName')}
        initialValue={
          dialog?.kind === 'duplicate' ? t('shows.copyOf', { name: dialog.show.name }) : ''
        }
        confirmLabel={t('shows.duplicate')}
        busy={duplicate.isPending}
        onSubmit={(name) =>
          dialog?.kind === 'duplicate' && duplicate.mutate({ showId: dialog.show.id, name })
        }
      />
      <PromptDialog
        open={dialog?.kind === 'snapshot'}
        onOpenChange={(next) => !next && close()}
        title={t('shows.snapshotTitle')}
        label={t('shows.snapshotName')}
        confirmLabel={t('shows.snapshot')}
        optional
        busy={snapshot.isPending}
        onSubmit={(name) => snapshot.mutate(name ? { name } : {})}
      />
      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={(next) => !next && close()}
        title={deletingOpen ? t('shows.deleteOpenTitle') : t('shows.deleteTitle')}
        message={t(deletingOpen ? 'shows.deleteOpenMessage' : 'shows.deleteMessage', {
          name: dialog?.kind === 'delete' ? dialog.show.name : '',
        })}
        confirmLabel={deletingOpen ? t('shows.deleteOpenConfirm') : t('shows.delete')}
        danger
        busy={remove.isPending}
        onConfirm={() =>
          dialog?.kind === 'delete' &&
          remove.mutate({ showId: dialog.show.id, ...(deletingOpen ? { force: true } : {}) })
        }
      />
    </div>
  );
}

interface CreateShowDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called with the new show (File > New show… opens it). */
  onCreated?: (show: Show) => void;
  venues: readonly { id: string; name: string }[];
  refresh: readonly (readonly string[])[];
}

export function CreateShowDialog({
  open,
  onClose,
  onCreated,
  venues,
  refresh,
}: CreateShowDialogProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [venueChoice, setVenueChoice] = useState<string>('');
  const [newVenueName, setNewVenueName] = useState('');
  const createVenue = useCommand(venueCreate, { invalidate: refresh });
  const createShow = useCommand(showCreate, { invalidate: refresh });

  useEffect(() => {
    if (!open) return;
    setName('');
    setNewVenueName('');
    setVenueChoice(venues[0]?.id ?? NEW_VENUE);
    // Reset only when the dialog opens (venues may refetch while it is open).
  }, [open]);

  const makingVenue = venueChoice === NEW_VENUE;
  const valid = name.trim().length > 0 && (!makingVenue || newVenueName.trim().length > 0);
  const busy = createVenue.isPending || createShow.isPending;

  const submit = async () => {
    if (!valid) return;
    try {
      const venueId = makingVenue
        ? (
            await createVenue.mutateAsync({
              name: newVenueName.trim(),
              // The stage captions are seeded in the language of the person creating the venue.
              captions: {
                upstage: t('plan.room.caption.upstage'),
                audience: t('plan.room.caption.audience'),
              },
            })
          ).id
        : (venueChoice as Show['venueId']);
      const created = await createShow.mutateAsync({ name: name.trim(), venueId });
      onClose();
      onCreated?.(created);
    } catch {
      // The mutations already reported the error as a toast.
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={t('shows.newTitle')}
      footer={
        <>
          <Button size="touch" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={!valid || busy}
            onClick={() => void submit()}
          >
            {t('shows.create')}
          </Button>
        </>
      }
    >
      <Field label={t('shows.name')}>
        <input
          className={controls.input}
          value={name}
          autoFocus
          maxLength={200}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field label={t('shows.venue')}>
        <select
          className={controls.select}
          value={venueChoice}
          onChange={(event) => setVenueChoice(event.target.value)}
        >
          {venues.map((venue) => (
            <option key={venue.id} value={venue.id}>
              {venue.name}
            </option>
          ))}
          <option value={NEW_VENUE}>{t('shows.newVenueOption')}</option>
        </select>
      </Field>
      {makingVenue ? (
        <Field label={t('shows.newVenueName')} hint={t('shows.newVenueHint')}>
          <input
            className={controls.input}
            value={newVenueName}
            maxLength={200}
            onChange={(event) => setNewVenueName(event.target.value)}
          />
        </Field>
      ) : null}
    </Modal>
  );
}

export const showsPanel = definePanel({
  id: 'shows',
  titleKey: 'panels.shows.title',
  descriptionKey: 'panels.shows.description',
  icon: ShowsIcon,
  component: ShowsPanel,
  permission: 'show.view',
  singleton: true,
});
