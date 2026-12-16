import { showDuplicate, showOpen, snapshotCreate } from '@beacon/core';
import type { Show } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelists } from '../api/program.js';
import { useShows, useStatus, useVenues } from '../api/queries.js';
import { useCommand } from '../api/use-command.js';
import { queryKeys } from '../lib/changes.js';
import { CuelistDialog } from '../panels/cuelist-dialog.js';
import { useOpenPanel } from '../panels/open-panel.js';
import { ImportPartsDialog } from '../panels/import-parts-dialog.js';
import { ImportShowDialog } from '../panels/import-show-dialog.js';
import { ImportVistaDialog } from '../panels/import-vista-dialog.js';
import { CreateShowDialog } from '../panels/shows.js';
import { requestCuelistTab, useClosedCuelists } from '../state/closed-cuelists.js';
import { Button } from '../ui/button.js';
import { Modal, PromptDialog } from '../ui/dialog.js';
import { useToast } from '../ui/toast.js';
import styles from './file-menu.module.css';

/** What the File menu items open (SPEC §10.1). Export downloads and opens nothing. */
export type FileDialog =
  | 'newShow'
  | 'openShow'
  | 'importShow'
  | 'importParts'
  | 'importVista'
  | 'save'
  | 'saveAs'
  | 'newCuelist'
  | 'openCuelist';

const REFRESH = [queryKeys.shows, queryKeys.venues, queryKeys.status, queryKeys.snapshots];

/** The URL that downloads the open show as a `.beaconshow` file (`GET /shows/{id}/export`). */
export const exportUrl = (showId: string): string =>
  `/api/v1/shows/${encodeURIComponent(showId)}/export`;

/** Start the download of a show export (the browser keeps the page; the cookie authenticates). */
export function downloadShow(showId: string): void {
  const link = document.createElement('a');
  link.href = exportUrl(showId);
  link.download = '';
  document.body.append(link);
  link.click();
  link.remove();
}

/**
 * The dialogs of the File menu. Beacon saves every edit at once, so **Save** takes a named
 * snapshot (a version to go back to) and **Save As…** copies the show under a new name and opens
 * the copy. **New cuelist…** and **Open cuelist…** work on the Cuelists panel's tabs.
 */
export function FileMenuDialogs(props: { dialog: FileDialog | null; onClose: () => void }) {
  const { dialog, onClose } = props;
  const { t } = useTranslation();
  const toast = useToast();
  const status = useStatus();
  const shows = useShows();
  const venues = useVenues();
  const currentId = status.data?.currentShowId ?? null;
  const currentShow = shows.data?.find((show) => show.id === currentId) ?? null;

  const open = useCommand(showOpen, {
    invalidate: REFRESH,
    onSuccess: (show) => {
      onClose();
      toast.push({ kind: 'success', message: t('shows.opened', { name: show.name }) });
    },
  });
  const duplicate = useCommand(showDuplicate, { invalidate: REFRESH });
  const snapshot = useCommand(snapshotCreate, {
    invalidate: REFRESH,
    onSuccess: (created) => {
      onClose();
      toast.push({ kind: 'success', message: t('shows.snapshotCreated', { name: created.name }) });
    },
  });

  const saveAs = async (name: string) => {
    if (!currentShow) return;
    try {
      const copy = await duplicate.mutateAsync({ showId: currentShow.id, name });
      open.mutate({ showId: copy.id });
    } catch {
      // The mutation already reported the error as a toast.
    }
  };

  return (
    <>
      <CreateShowDialog
        open={dialog === 'newShow'}
        onClose={onClose}
        onCreated={(show) => open.mutate({ showId: show.id })}
        venues={venues.data ?? []}
        refresh={REFRESH}
      />
      <OpenShowDialog
        open={dialog === 'openShow'}
        shows={shows.data ?? []}
        currentId={currentId}
        venueName={(id) => venues.data?.find((venue) => venue.id === id)?.name ?? ''}
        busy={open.isPending}
        onClose={onClose}
        onOpen={(show) => open.mutate({ showId: show.id })}
      />
      <ImportShowDialog
        open={dialog === 'importShow'}
        venues={venues.data ?? []}
        refresh={REFRESH}
        onClose={onClose}
        onOpenShow={(show) => open.mutate({ showId: show.id })}
      />
      <ImportVistaDialog
        open={dialog === 'importVista'}
        refresh={REFRESH}
        onClose={onClose}
        onOpenShow={(show) => open.mutate({ showId: show.id })}
      />
      <ImportPartsDialog
        open={dialog === 'importParts'}
        shows={shows.data ?? []}
        currentId={currentId}
        onClose={onClose}
      />
      <PromptDialog
        open={dialog === 'save'}
        onOpenChange={(next) => !next && onClose()}
        title={t('fileMenu.saveTitle', { name: currentShow?.name ?? '' })}
        label={t('shows.snapshotName')}
        confirmLabel={t('fileMenu.saveConfirm')}
        optional
        busy={snapshot.isPending}
        onSubmit={(name) => snapshot.mutate(name ? { name } : {})}
      />
      <PromptDialog
        open={dialog === 'saveAs'}
        onOpenChange={(next) => !next && onClose()}
        title={t('fileMenu.saveAsTitle')}
        label={t('fileMenu.saveAsName')}
        initialValue={currentShow ? t('shows.copyOf', { name: currentShow.name }) : ''}
        confirmLabel={t('fileMenu.saveAsConfirm')}
        busy={duplicate.isPending || open.isPending}
        onSubmit={(name) => void saveAs(name)}
      />
      <CuelistDialog
        state={dialog === 'newCuelist' ? { kind: 'create' } : null}
        onClose={onClose}
      />
      <OpenCuelistDialog open={dialog === 'openCuelist'} onClose={onClose} />
    </>
  );
}

function OpenShowDialog(props: {
  open: boolean;
  shows: readonly Show[];
  currentId: string | null;
  venueName: (id: string) => string;
  busy: boolean;
  onClose: () => void;
  onOpen: (show: Show) => void;
}) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => {
    if (props.open) setPicked(null);
  }, [props.open]);
  const choice = props.shows.find((show) => show.id === picked) ?? null;
  const sorted = [...props.shows].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Modal
      open={props.open}
      onOpenChange={(next) => !next && props.onClose()}
      title={t('fileMenu.openShowTitle')}
      footer={
        <>
          <Button size="touch" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={!choice || choice.id === props.currentId || props.busy}
            onClick={() => choice && props.onOpen(choice)}
          >
            {t('shows.open')}
          </Button>
        </>
      }
    >
      {sorted.length === 0 ? (
        <p>{t('fileMenu.noShows')}</p>
      ) : (
        <ul className={styles.list} aria-label={t('shows.title')}>
          {sorted.map((show) => (
            <li key={show.id}>
              <button
                type="button"
                className={styles.choice}
                aria-pressed={picked === show.id}
                onClick={() => setPicked(show.id)}
                onDoubleClick={() => show.id !== props.currentId && props.onOpen(show)}
              >
                <span className={styles.name}>{show.name}</span>
                <span className={styles.note}>
                  {show.id === props.currentId
                    ? t('shows.openBadge')
                    : props.venueName(show.venueId)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

/** Every cuelist of the show; picking one reopens its tab (if closed) and brings it forward. */
function OpenCuelistDialog(props: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const cuelists = useCuelists();
  const { closed, reopen } = useClosedCuelists();
  const openPanel = useOpenPanel();
  const pick = (id: string) => {
    reopen(id);
    openPanel('cuelistTabs');
    requestCuelistTab(id);
    props.onClose();
  };
  const lists = cuelists.data ?? [];
  return (
    <Modal
      open={props.open}
      onOpenChange={(next) => !next && props.onClose()}
      title={t('fileMenu.openCuelistTitle')}
      description={t('fileMenu.openCuelistHint')}
      footer={
        <Button size="touch" onClick={props.onClose}>
          {t('common.cancel')}
        </Button>
      }
    >
      {lists.length === 0 ? (
        <p>{t('cuelistTabs.emptyView')}</p>
      ) : (
        <ul className={styles.list} aria-label={t('cuelistTabs.tabs')}>
          {lists.map((cuelist) => (
            <li key={cuelist.id}>
              <button type="button" className={styles.choice} onClick={() => pick(cuelist.id)}>
                <span className={styles.note}>{cuelist.number}</span>
                <span className={styles.name}>{cuelist.name}</span>
                <span className={styles.note}>
                  {closed.includes(cuelist.id) ? t('fileMenu.closedTab') : t('fileMenu.openTab')}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
