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
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { ConfirmDialog } from '../ui/dialog.js';
import controls from '../ui/controls.module.css';
import { Field } from '../ui/field.js';
import panel from '../ui/panel.module.css';
import { BookIcon, UploadIcon } from '../ui/rig-icons.js';
import { useToast } from '../ui/toast.js';
import { AddFixturesHost } from './add-fixtures-dialog.js';
import { LibraryImportDialog } from './library-import-dialog.js';
import styles from './library.module.css';
import { focusOrOpenPanel } from './open-panel.js';
import { writePatchDrag } from '../lib/patch-dnd.js';
import { openAddFixtures } from '../state/add-fixtures-popup.js';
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
  const [dropped, setDropped] = useState<File[] | null>(null);
  const [dragging, setDragging] = useState(false);
  /** The actions menu of a result row: at the pointer (right-click) or under its "..." button. */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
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

  /**
   * "Patch fixture": open Add fixtures with the chosen type and the mode being looked at. When the
   * Add Fixtures panel is the one open it gets them instead, and is brought to the front.
   */
  const patchFixture = () => {
    if (!selected) return;
    const where = openAddFixtures({
      choice:
        selected.scope === 'venue'
          ? { kind: 'venue', profileId: selected.profileId }
          : { kind: 'library', key: selected.key },
      modeIndex,
    });
    if (where === 'panel') {
      focusOrOpenPanel(props.containerApi, 'patchAdd', t('patchAdd.panelTitle'));
    }
  };

  /** Pick a row and open its actions menu (right-click, or the "..." button). */
  const openRowMenu = (row: NonNullable<Selected>, x: number, y: number) => {
    const same =
      selected?.scope === row.scope &&
      (row.scope === 'library'
        ? selected.scope === 'library' && selected.key === row.key
        : selected.scope === 'venue' && selected.profileId === row.profileId);
    if (!same) {
      setSelected(row);
      setModeIndex(0);
    }
    setMenu({ x, y });
  };
  const rowMenuButton = (row: NonNullable<Selected>) =>
    canEditLibrary ? (
      <button
        type="button"
        className={styles.rowMenu}
        aria-label={t('libraryPanel.rowMenu')}
        aria-haspopup="menu"
        data-testid="library-row-menu"
        onClick={(event) => {
          const box = event.currentTarget.getBoundingClientRect();
          openRowMenu(row, box.left, box.bottom + 4);
        }}
      >
        …
      </button>
    ) : null;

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
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) {
      setDropped(files);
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
            <li key={entry.key} className={styles.row}>
              <button
                type="button"
                className={styles.item}
                onContextMenu={(event) => {
                  if (!canEditLibrary) return;
                  event.preventDefault();
                  openRowMenu({ scope: 'library', key: entry.key }, event.clientX, event.clientY);
                }}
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
              {rowMenuButton({ scope: 'library', key: entry.key })}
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
          <li key={p.id} className={styles.row}>
            <button
              type="button"
              className={styles.item}
              onContextMenu={(event) => {
                if (!canEditLibrary) return;
                event.preventDefault();
                openRowMenu({ scope: 'venue', profileId: p.id }, event.clientX, event.clientY);
              }}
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
            {rowMenuButton({ scope: 'venue', profileId: p.id })}
          </li>
        ))}
      </ul>
    );

  const inUse = venueProfile ? (usage.get(venueProfile.id) ?? 0) : 0;

  /** What can be done with the type in the selected row: the ways into the Profile Editor and the
   *  library's housekeeping, which used to be buttons on the details card. */
  const menuItems: ContextMenuItem[] = [];
  if (canEditLibrary && selected) {
    menuItems.push({
      id: 'edit',
      label: selected.scope === 'venue' ? t('libraryPanel.edit') : t('libraryPanel.editCopy'),
      disabled: !shownProfile,
      onSelect: editCopy,
    });
    if (selected.scope === 'venue') {
      menuItems.push({
        id: 'saveToMine',
        label: t('libraryPanel.saveToMine'),
        disabled: busy || !venueProfile,
        onSelect: () => void saveVenueToMine(),
      });
      menuItems.push({
        id: 'removeFromVenue',
        label: t('libraryPanel.removeFromVenue'),
        disabled: inUse > 0 || !venueProfile,
        separatorBefore: true,
        onSelect: () => {
          setConfirmError(null);
          if (venueProfile) setConfirm({ kind: 'deleteVenue', profile: venueProfile });
        },
      });
    } else if (entryIsMine && mineEntry) {
      menuItems.push({
        id: 'deleteMine',
        label: t('libraryPanel.deleteMine'),
        separatorBefore: true,
        onSelect: () => {
          setConfirmError(null);
          setConfirm({ kind: 'deleteMine', entry: mineEntry });
        },
      });
    }
  }

  return (
    // The whole panel accepts dropped fixture files.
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
              <div className={styles.detailScroll}>
                <ProfileDetails
                  profile={shownProfile}
                  modeIndex={modeIndex}
                  onModeIndexChange={setModeIndex}
                  license={selected.scope === 'library' ? libraryFixture.data?.license : undefined}
                />
              </div>
              {canPatch ? (
                <div className={styles.detailFooter}>
                  <Button
                    variant="primary"
                    title={t('libraryPatch.patchFixtureHint')}
                    onClick={patchFixture}
                  >
                    {t('libraryPatch.patchFixture')}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>

      <LibraryImportDialog
        open={importOpen}
        onOpenChange={setImportOpen}
        initialFiles={dropped}
        onEditRequested={openEditor}
      />
      <AddFixturesHost />
      {menu && menuItems.length > 0 ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={t('libraryPanel.rowMenuLabel')}
          items={menuItems}
          onClose={() => setMenu(null)}
        />
      ) : null}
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
