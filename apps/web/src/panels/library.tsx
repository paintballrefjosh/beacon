import { profileDelete } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import type { DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  deleteFromUserLibrary,
  libraryKeys,
  saveToUserLibrary,
  useFixtures,
  useLibraryFixture,
  useLibraryManufacturers,
  useLibrarySearch,
  useLibraryStatus,
  useProfiles,
} from '../api/rig.js';
import type { LibraryEntry } from '../api/rig.js';
import { useCan, useClient } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import { copyForEditing } from '../lib/profile-edit.js';
import { useDebounced } from '../lib/use-debounced.js';
import { profileEditorRequest } from '../state/profile-editor.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../ui/dialog.js';
import controls from '../ui/controls.module.css';
import { Field } from '../ui/field.js';
import panel from '../ui/panel.module.css';
import { BookIcon, UploadIcon } from '../ui/rig-icons.js';
import { useToast } from '../ui/toast.js';
import { AddFixturesDialog } from './add-fixtures-dialog.js';
import type { FixtureChoice } from './add-fixtures-dialog.js';
import { LibraryImportDialog } from './library-import-dialog.js';
import styles from './library.module.css';
import { focusOrOpenPanel } from './open-panel.js';
import { writePatchDrag } from '../lib/patch-dnd.js';
import { patchAddStore } from '../state/patch-add.js';
import { definePanel } from './panel-definition.js';
import type { PanelProps } from './panel-definition.js';
import { ProfileDetails } from './profile-details.js';

type Scope = 'library' | 'venue';
type Selected = { scope: 'library'; key: string } | { scope: 'venue'; profileId: string } | null;
type Confirm =
  | { kind: 'deleteMine'; entry: LibraryEntry }
  | { kind: 'deleteVenue'; profile: FixtureProfile }
  | null;

/** The mode a drag carries: the one chosen in the details, kept inside the type's mode list. */
const dragModeIndex = (wanted: number, count: number): number =>
  Math.max(0, Math.min(wanted, count - 1));

/** Fixture Library: browse the shared libraries, look at any fixture's channels, import files. */
function LibraryPanel(props: PanelProps) {
  const { t } = useTranslation();
  const can = useCan();
  const client = useClient();
  const run = useRigRun();
  const toast = useToast();
  const queryClient = useQueryClient();
  const canEditLibrary = can('library.edit');
  const canPatch = can('patch.edit');

  const [scope, setScope] = useState<Scope>('library');
  const [query, setQuery] = useState('');
  const [manufacturer, setManufacturer] = useState('');
  const [selected, setSelected] = useState<Selected>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [customOnly, setCustomOnly] = useState(false);
  const [modeIndex, setModeIndex] = useState(0);
  const [dropped, setDropped] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [addChoice, setAddChoice] = useState<FixtureChoice | null>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const debounced = useDebounced(query, 250);
  const status = useLibraryStatus();
  const manufacturers = useLibraryManufacturers();
  const search = useLibrarySearch(debounced, manufacturer, 60, customOnly ? 'user' : undefined);
  const venueProfiles = useProfiles();
  const fixtures = useFixtures();

  const libraryKey = selected?.scope === 'library' ? selected.key : null;
  const libraryFixture = useLibraryFixture(libraryKey);
  const venueProfile =
    selected?.scope === 'venue'
      ? venueProfiles.data?.find((p) => p.id === selected.profileId)
      : undefined;
  const shownProfile: FixtureProfile | undefined =
    selected?.scope === 'venue' ? venueProfile : libraryFixture.data?.profile;

  const usage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const fixture of fixtures.data ?? []) {
      counts.set(fixture.profileId, (counts.get(fixture.profileId) ?? 0) + 1);
    }
    return counts;
  }, [fixtures.data]);

  const q = query.trim().toLowerCase();
  const venueList = (venueProfiles.data ?? []).filter(
    (p) =>
      (q === '' || `${p.manufacturer} ${p.model}`.toLowerCase().includes(q)) &&
      (manufacturer === '' || p.manufacturer.toLowerCase() === manufacturer.toLowerCase()),
  );
  const results = search.data?.results ?? [];
  const libraryMissing = status.data?.available === false;

  const openEditor = () =>
    focusOrOpenPanel(props.containerApi, 'profileEditor', t('profileEditor.panelTitle'));

  /** "Use in patch": hand the chosen type and mode to the Add fixtures panel and show it. */
  const sendToPatch = () => {
    if (!selected) return;
    patchAddStore.useProfile(
      selected.scope === 'venue'
        ? { kind: 'venue', profileId: selected.profileId }
        : { kind: 'library', key: selected.key },
      modeIndex,
    );
    focusOrOpenPanel(props.containerApi, 'patchAdd', t('patchAdd.panelTitle'));
  };

  const editCopy = () => {
    if (!shownProfile) return;
    if (selected?.scope === 'venue') {
      profileEditorRequest.openVenueProfile(shownProfile.id);
    } else {
      profileEditorRequest.openDraft(copyForEditing(shownProfile), t('libraryPanel.copyNote'));
    }
    openEditor();
  };

  const saveVenueToMine = async () => {
    if (!venueProfile) return;
    setBusy(true);
    try {
      const result = await saveToUserLibrary(client, venueProfile);
      await queryClient.invalidateQueries({ queryKey: libraryKeys.all });
      toast.push({
        kind: 'success',
        message: t(
          result.created ? 'libraryPanel.import.savedToMine' : 'libraryPanel.import.updatedInMine',
          {
            name: `${venueProfile.manufacturer} ${venueProfile.model}`,
          },
        ),
      });
    } catch (error) {
      toast.push({ kind: 'error', message: describeError(t, error).message });
    } finally {
      setBusy(false);
    }
  };

  const doConfirm = async () => {
    if (!confirm) return;
    setBusy(true);
    setConfirmError(null);
    try {
      if (confirm.kind === 'deleteMine') {
        await deleteFromUserLibrary(client, confirm.entry.key);
        await queryClient.invalidateQueries({ queryKey: libraryKeys.all });
        if (selected?.scope === 'library' && selected.key === confirm.entry.key) setSelected(null);
      } else {
        await run(profileDelete, { profileId: confirm.profile.id });
        if (selected?.scope === 'venue' && selected.profileId === confirm.profile.id)
          setSelected(null);
      }
      setConfirm(null);
    } catch (error) {
      const described = describeError(t, error);
      setConfirmError([described.message, ...described.details].join(' '));
    } finally {
      setBusy(false);
    }
  };

  const onDrop = (event: DragEvent) => {
    if (!canEditLibrary) return;
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) {
      setDropped(file);
      setImportOpen(true);
    }
  };

  const entryIsMine = libraryFixture.data?.source === 'user';
  const mineEntry = results.find((r) => r.key === libraryKey);

  const list =
    scope === 'library' ? (
      libraryMissing && results.length === 0 ? (
        <div className={panel.empty} role="status">
          <p>{t('libraryPanel.notInstalled')}</p>
          <p className={panel.muted}>{status.data?.hint ?? t('libraryPanel.notInstalledHint')}</p>
        </div>
      ) : search.isError ? (
        <div className={panel.empty} role="alert">
          {t('errors.loadFailed')}
        </div>
      ) : results.length === 0 && !search.isFetching ? (
        <div className={panel.empty}>
          <p>{t('libraryPanel.noResults')}</p>
          {canEditLibrary ? <p className={panel.muted}>{t('libraryPanel.noResultsHint')}</p> : null}
        </div>
      ) : (
        <ul className={styles.list} aria-label={t('libraryPanel.listLabel')}>
          {results.map((entry) => (
            <li key={entry.key}>
              <button
                type="button"
                className={styles.item}
                draggable={canPatch}
                onDragStart={(event) => {
                  const index = dragModeIndex(
                    selected?.scope === 'library' && selected.key === entry.key ? modeIndex : 0,
                    entry.modes.length,
                  );
                  const mode = entry.modes[index];
                  writePatchDrag(
                    event.dataTransfer,
                    {
                      kind: 'profile',
                      choice: { kind: 'library', key: entry.key },
                      modeIndex: index,
                    },
                    {
                      footprint: mode?.footprint ?? 1,
                      label: `${entry.manufacturer} ${entry.model}`,
                      modeName: mode?.name ?? null,
                    },
                  );
                }}
                aria-current={selected?.scope === 'library' && selected.key === entry.key}
                onClick={() => {
                  setSelected({ scope: 'library', key: entry.key });
                  setModeIndex(0);
                }}
              >
                <span className={styles.itemTitle}>
                  <strong>{entry.model}</strong>
                  <span className={panel.muted}> · {entry.manufacturer}</span>
                </span>
                <span className={styles.itemMeta}>
                  {entry.source === 'user' ? (
                    <span className={styles.mine}>{t('libraryPanel.mine')}</span>
                  ) : null}
                  {entry.categories.slice(0, 2).join(', ')}
                  {' · '}
                  {t('libraryPanel.modeSummary', { count: entry.modes.length })}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )
    ) : venueProfiles.isError ? (
      <div className={panel.empty} role="alert">
        {t('libraryPanel.noShow')}
      </div>
    ) : venueList.length === 0 && !venueProfiles.isPending ? (
      <div className={panel.empty}>
        <p>{t('libraryPanel.venueEmpty')}</p>
      </div>
    ) : (
      <ul className={styles.list} aria-label={t('libraryPanel.venueListLabel')}>
        {venueList.map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className={styles.item}
              draggable={canPatch}
              onDragStart={(event) => {
                const index = dragModeIndex(
                  selected?.scope === 'venue' && selected.profileId === p.id ? modeIndex : 0,
                  p.modes.length,
                );
                const mode = p.modes[index];
                writePatchDrag(
                  event.dataTransfer,
                  {
                    kind: 'profile',
                    choice: { kind: 'venue', profileId: p.id },
                    modeIndex: index,
                  },
                  {
                    footprint: mode?.footprint ?? 1,
                    label: `${p.manufacturer} ${p.model}`,
                    modeName: mode?.name ?? null,
                  },
                );
              }}
              aria-current={selected?.scope === 'venue' && selected.profileId === p.id}
              onClick={() => {
                setSelected({ scope: 'venue', profileId: p.id });
                setModeIndex(0);
              }}
            >
              <span className={styles.itemTitle}>
                <strong>{p.model}</strong>
                <span className={panel.muted}> · {p.manufacturer}</span>
              </span>
              <span className={styles.itemMeta}>
                {(usage.get(p.id) ?? 0) === 0
                  ? t('libraryPanel.notUsed')
                  : t('libraryPanel.usedBy', { count: usage.get(p.id) ?? 0 })}
                {' · '}
                {t('libraryPanel.modeSummary', { count: p.modes.length })}
              </span>
            </button>
          </li>
        ))}
      </ul>
    );

  const inUse = venueProfile ? (usage.get(venueProfile.id) ?? 0) : 0;

  return (
    // The whole panel accepts a dropped fixture file.
    <div
      className={`${panel.root} ${styles.root} ${dragging ? styles.dragging : ''}`}
      onDragOver={(event) => {
        if (!canEditLibrary) return;
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <div className={panel.toolbar} role="toolbar" aria-label={t('libraryPanel.toolbar')}>
        <div className={styles.segment} role="tablist" aria-label={t('libraryPanel.scope')}>
          {(['library', 'venue'] as const).map((s) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={scope === s}
              className={styles.segmentButton}
              onClick={() => {
                setScope(s);
                setSelected(null);
              }}
            >
              {t(s === 'library' ? 'libraryPanel.scopeLibrary' : 'libraryPanel.scopeVenue')}
            </button>
          ))}
        </div>
        <Field label={t('libraryPanel.search')} className={styles.search}>
          <input
            className={controls.input}
            type="search"
            value={query}
            placeholder={t('libraryPanel.searchPlaceholder')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </Field>
        {scope === 'library' ? (
          <label className={`${controls.checkbox} ${styles.customOnly}`}>
            <input
              type="checkbox"
              checked={customOnly}
              onChange={(event) => setCustomOnly(event.target.checked)}
            />
            {t('libraryPatch.customOnly')}
          </label>
        ) : null}
        <Field label={t('libraryPanel.manufacturer')}>
          <select
            className={controls.select}
            value={manufacturer}
            onChange={(event) => setManufacturer(event.target.value)}
          >
            <option value="">{t('libraryPanel.allManufacturers')}</option>
            {(manufacturers.data?.manufacturers ?? []).map((m) => (
              <option key={m.name} value={m.name}>
                {m.name} ({m.count})
              </option>
            ))}
          </select>
        </Field>
        <span className={panel.spacer} />
        {canEditLibrary ? (
          <Button
            variant="primary"
            onClick={() => {
              setDropped(null);
              setImportOpen(true);
            }}
          >
            <UploadIcon size={16} />
            {t('libraryPanel.importFile')}
          </Button>
        ) : null}
      </div>
      {status.data && scope === 'library' ? (
        <p className={styles.status} aria-live="polite">
          {t('libraryPanel.statusLine', {
            total: status.data.counts.total,
            mine: status.data.counts.user,
            manufacturers: status.data.manufacturers,
          })}
        </p>
      ) : null}

      <div className={styles.split}>
        <section className={styles.listPane} aria-label={t('libraryPanel.listPane')}>
          {list}
        </section>
        <section className={styles.detailPane} aria-label={t('libraryPanel.detailPane')}>
          {!selected ? (
            <div className={panel.empty}>
              <BookIcon size={28} />
              <p>{t('libraryPanel.pickOne')}</p>
            </div>
          ) : !shownProfile ? (
            <p className={panel.muted}>
              {libraryFixture.isError ? t('errors.loadFailed') : t('common.loading')}
            </p>
          ) : (
            <>
              <div className={styles.actions}>
                {canPatch ? (
                  <Button variant="primary" onClick={sendToPatch}>
                    {t('libraryPatch.useInPatch')}
                  </Button>
                ) : null}
                {canPatch ? (
                  <Button
                    onClick={() =>
                      setAddChoice(
                        selected.scope === 'venue'
                          ? { kind: 'venue', profileId: selected.profileId }
                          : { kind: 'library', key: selected.key },
                      )
                    }
                  >
                    {t('libraryPanel.addFixtures')}
                  </Button>
                ) : null}
                {canEditLibrary ? (
                  <Button onClick={editCopy}>
                    {selected.scope === 'venue'
                      ? t('libraryPanel.edit')
                      : t('libraryPanel.editCopy')}
                  </Button>
                ) : null}
                {canEditLibrary && selected.scope === 'venue' ? (
                  <Button disabled={busy} onClick={() => void saveVenueToMine()}>
                    {t('libraryPanel.saveToMine')}
                  </Button>
                ) : null}
                {canEditLibrary && selected.scope === 'venue' ? (
                  <Button
                    variant="danger"
                    disabled={inUse > 0}
                    title={
                      inUse > 0 ? t('libraryPanel.cannotDeleteInUse', { count: inUse }) : undefined
                    }
                    onClick={() => {
                      setConfirmError(null);
                      if (venueProfile) setConfirm({ kind: 'deleteVenue', profile: venueProfile });
                    }}
                  >
                    {t('libraryPanel.removeFromVenue')}
                  </Button>
                ) : null}
                {canEditLibrary && selected.scope === 'library' && entryIsMine && mineEntry ? (
                  <Button
                    variant="danger"
                    onClick={() => {
                      setConfirmError(null);
                      setConfirm({ kind: 'deleteMine', entry: mineEntry });
                    }}
                  >
                    {t('libraryPanel.deleteMine')}
                  </Button>
                ) : null}
              </div>
              <ProfileDetails
                profile={shownProfile}
                modeIndex={modeIndex}
                onModeIndexChange={setModeIndex}
                license={selected.scope === 'library' ? libraryFixture.data?.license : undefined}
              />
            </>
          )}
        </section>
      </div>

      <LibraryImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        initialFile={dropped}
        onEditRequested={openEditor}
      />
      <AddFixturesDialog
        open={addChoice !== null}
        onOpenChange={(open) => {
          if (!open) setAddChoice(null);
        }}
        initialChoice={addChoice ?? undefined}
      />
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={
          confirm?.kind === 'deleteMine'
            ? t('libraryPanel.deleteMineTitle')
            : t('libraryPanel.removeFromVenueTitle')
        }
        message={
          confirmError ??
          (confirm?.kind === 'deleteMine'
            ? t('libraryPanel.deleteMineMessage', {
                name: `${confirm.entry.manufacturer} ${confirm.entry.model}`,
              })
            : confirm?.kind === 'deleteVenue'
              ? t('libraryPanel.removeFromVenueMessage', {
                  name: `${confirm.profile.manufacturer} ${confirm.profile.model}`,
                })
              : '')
        }
        confirmLabel={
          confirm?.kind === 'deleteMine'
            ? t('libraryPanel.deleteMine')
            : t('libraryPanel.removeFromVenue')
        }
        danger
        busy={busy}
        onConfirm={() => void doConfirm()}
      />
    </div>
  );
}

export const libraryPanel = definePanel({
  id: 'library',
  titleKey: 'libraryPanel.panelTitle',
  descriptionKey: 'libraryPanel.panelDescription',
  icon: BookIcon,
  component: LibraryPanel,
  permission: 'show.view',
  singleton: true,
});
