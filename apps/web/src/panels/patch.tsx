import {
  BeaconError,
  fixtureDelete,
  fixtureUnpatch,
  fixtureUpdate,
  fixturePatch,
  redo as redoCommand,
  undo as undoCommand,
} from '@beacon/core';
import { useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useFixtures, useHistory, usePatchMap, useProfiles } from '../api/rig.js';
import { useCan } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import { errorMessage } from '../lib/errors.js';
import { buildRows, formatAddress, parseAddressInput } from '../lib/patch-rows.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../ui/dialog.js';
import panel from '../ui/panel.module.css';
import { EditIcon, RedoIcon, TableIcon, TrashIcon, UndoIcon } from '../ui/rig-icons.js';
import { useToast } from '../ui/toast.js';
import { AddFixturesDialog } from './add-fixtures-dialog.js';
import { MvrImportDialog } from './mvr/mvr-import-dialog.js';
import { FixtureEditDialog } from './fixture-edit-dialog.js';
import { definePanel } from './panel-definition.js';
import { PatchSequentialDialog, RenumberDialog } from './patch-dialogs.js';
import { PatchTable } from './patch-table.js';
import { PatchUniverses } from './patch-universes.js';
import type { EditField, EditResult } from './patch-table.js';
import styles from './patch.module.css';

type DialogKind = 'add' | 'patch' | 'renumber' | 'delete' | 'mvr' | null;
type PatchView = 'list' | 'universes';

const VIEW_KEY = 'beacon.patch.view';

/** The view last used in this browser (the list when there is none or storage is blocked). */
function readView(): PatchView {
  try {
    return globalThis.localStorage.getItem(VIEW_KEY) === 'universes' ? 'universes' : 'list';
  } catch {
    return 'list';
  }
}

function isNoShow(error: unknown): boolean {
  return BeaconError.is(error) && error.code === 'CONFLICT';
}

/** Patch: every fixture of the venue as a spreadsheet, with the tools to address and renumber. */
function PatchPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('patch.edit');
  const toast = useToast();
  const run = useRigRun();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const patchMap = usePatchMap();
  const history = useHistory();
  const selection = useFixtureSelection();
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [busy, setBusy] = useState(false);
  const [view, setViewState] = useState<PatchView>(readView);
  const [editId, setEditId] = useState<string | null>(null);

  const setView = (next: PatchView) => {
    setViewState(next);
    try {
      globalThis.localStorage.setItem(VIEW_KEY, next);
    } catch {
      // the choice lasts until the panel closes
    }
  };

  const { patched, unpatched } = useMemo(
    () => buildRows(fixtures.data ?? [], profiles.data ?? [], patchMap.data?.conflicts ?? []),
    [fixtures.data, profiles.data, patchMap.data],
  );
  const rowById = useMemo(() => {
    const map = new Map<string, PatchRow>();
    for (const row of [...patched, ...unpatched]) map.set(row.id, row);
    return map;
  }, [patched, unpatched]);
  // Selection order matters (sequential patching, renumbering): keep the store's order.
  const selectedRows = useMemo(
    () => selection.flatMap((id) => rowById.get(id) ?? []),
    [selection, rowById],
  );
  const selectedPatched = selectedRows.filter((r) => r.universe !== null);
  const allRows = useMemo(() => [...patched, ...unpatched], [patched, unpatched]);
  const editRow = editId === null ? null : (rowById.get(editId) ?? null);
  const editModes = useMemo(
    () =>
      (profiles.data ?? [])
        .find((p) => p.id === editRow?.profileId)
        ?.modes.map((m) => ({ id: m.id, name: m.name, footprint: m.footprint })) ?? [],
    [profiles.data, editRow?.profileId],
  );
  const total = patched.length + unpatched.length;
  const conflictCount = patchMap.data?.conflicts.length ?? 0;
  const undoEntry = history.data?.undo[0];
  const redoEntry = history.data?.redo[0];

  const onEdit = async (
    row: PatchRow,
    field: EditField,
    text: string,
    force: boolean,
  ): Promise<EditResult> => {
    const fail = (message: string): EditResult => ({
      ok: false,
      message,
      details: [],
      canForce: false,
    });
    try {
      if (field === 'name') {
        const name = text.trim();
        if (!name) return fail(t('patch.nameRequired'));
        await run(fixtureUpdate, { updates: [{ id: row.id, name }] });
      } else if (field === 'number') {
        const value = text.trim();
        const number = Number(value);
        if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < 1) {
          return fail(t('patch.numberInvalid'));
        }
        await run(fixtureUpdate, { updates: [{ id: row.id, number }] });
      } else {
        const parsed = parseAddressInput(text, row.universe);
        if (parsed.kind === 'error') return fail(t(`patch.addressError.${parsed.reason}`));
        if (parsed.kind === 'unpatch') {
          await run(fixtureUnpatch, { ids: [row.id] });
        } else {
          await run(fixturePatch, {
            assignments: [{ id: row.id, universe: parsed.universe, address: parsed.address }],
            allowOverlap: force,
          });
        }
      }
      return { ok: true };
    } catch (error) {
      const described = describeError(t, error);
      return {
        ok: false,
        message: described.message,
        details: described.details,
        canForce: field === 'address' && described.overlaps !== null,
      };
    }
  };

  /** A block dragged to a new start address on the universe map. */
  const moveFixture = async (row: PatchRow, universe: number, address: number) => {
    const result = await onEdit(row, 'address', formatAddress(universe, address), false);
    if (result.ok) return null;
    return [result.message, ...result.details].join(' ');
  };

  const guarded = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  const unpatchSelected = () =>
    guarded(async () => {
      await run(fixtureUnpatch, { ids: selectedPatched.map((r) => r.id) });
      toast.push({
        kind: 'success',
        message: t('patch.unpatched', { count: selectedPatched.length }),
      });
    });

  const deleteSelected = () =>
    guarded(async () => {
      const ids = selectedRows.map((r) => r.id);
      await run(fixtureDelete, { ids: ids });
      fixtureSelection.remove(ids);
      setDialog(null);
      toast.push({ kind: 'success', message: t('patch.deleted', { count: ids.length }) });
    });

  const doHistory = (kind: 'undo' | 'redo') =>
    guarded(async () => {
      const out = await run(kind === 'undo' ? undoCommand : redoCommand, { steps: 1 });
      const summary = out.entries[0]?.summary;
      toast.push({
        kind: 'info',
        message: summary
          ? t(kind === 'undo' ? 'patch.undone' : 'patch.redone', { summary })
          : t('patch.nothingToDo'),
      });
    });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey && canEdit) {
      const key = event.key.toLowerCase();
      if (key === 'z') {
        event.preventDefault();
        void doHistory(event.shiftKey ? 'redo' : 'undo');
      } else if (key === 'y') {
        event.preventDefault();
        void doHistory('redo');
      }
    }
  };

  // ---- states before there is a table -------------------------------------------------------

  const loadError = fixtures.error ?? profiles.error ?? patchMap.error;
  const noShow = fixtures.isError || profiles.isError;
  let body;
  if (fixtures.isError || profiles.isError) {
    body = (
      <div className={panel.empty} role={isNoShow(loadError) ? 'status' : 'alert'}>
        {isNoShow(loadError) ? t('patch.noShow') : t('errors.loadFailed')}
      </div>
    );
  } else if (fixtures.isPending || profiles.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (total === 0) {
    body = (
      <div className={panel.empty}>
        <p>{canEdit ? t('patch.emptyEdit') : t('patch.emptyView')}</p>
        {canEdit ? (
          <div className={styles.emptyActions}>
            <Button variant="primary" size="touch" onClick={() => setDialog('add')}>
              {t('patch.addFixtures')}
            </Button>
            <Button size="touch" onClick={() => setDialog('mvr')}>
              {t('mvr.open')}
            </Button>
          </div>
        ) : null}
      </div>
    );
  } else {
    body =
      view === 'universes' ? (
        <PatchUniverses
          rows={allRows}
          selection={selection}
          onSelectionChange={(ids) => fixtureSelection.set(ids)}
          canEdit={canEdit}
          onEditRow={(row) => setEditId(row.id)}
          onMove={moveFixture}
        />
      ) : (
        <PatchTable
          patched={patched}
          unpatched={unpatched}
          selection={selection}
          onSelectionChange={(ids) => fixtureSelection.set(ids)}
          canEdit={canEdit}
          onEdit={onEdit}
          onDeleteKey={() => setDialog('delete')}
          {...(canEdit ? { onEditRow: (row: PatchRow) => setEditId(row.id) } : {})}
        />
      );
  }

  return (
    <div className={`${panel.root} ${styles.root}`} onKeyDown={onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('patch.toolbar')}>
        {canEdit && !noShow ? (
          <>
            <Button variant="primary" onClick={() => setDialog('add')}>
              {t('patch.addFixtures')}
            </Button>
            <Button data-testid="patch-import-mvr" onClick={() => setDialog('mvr')}>
              {t('mvr.open')}
            </Button>
            <Button disabled={selectedRows.length === 0 || busy} onClick={() => setDialog('patch')}>
              {t('patch.patchSelected')}
            </Button>
            <Button
              disabled={selectedPatched.length === 0 || busy}
              onClick={() => void unpatchSelected()}
            >
              {t('patch.unpatch')}
            </Button>
            <Button
              disabled={selectedRows.length !== 1 || busy}
              title={selectedRows.length === 1 ? undefined : t('patchEdit.selectOne')}
              data-testid="patch-edit"
              onClick={() => setEditId(selectedRows[0]?.id ?? null)}
            >
              <EditIcon size={16} />
              {t('patchEdit.button')}
            </Button>
            <Button
              disabled={selectedRows.length === 0 || busy}
              onClick={() => setDialog('renumber')}
            >
              {t('patch.renumber')}
            </Button>
            <Button
              variant="danger"
              disabled={selectedRows.length === 0 || busy}
              onClick={() => setDialog('delete')}
            >
              <TrashIcon size={16} />
              {t('patch.delete')}
            </Button>
            <span className={styles.divider} aria-hidden="true" />
            <Button
              variant="ghost"
              disabled={!undoEntry || busy}
              title={
                undoEntry
                  ? t('patch.undoTitle', { summary: undoEntry.summary })
                  : t('patch.nothingToUndo')
              }
              aria-label={t('patch.undo')}
              onClick={() => void doHistory('undo')}
            >
              <UndoIcon size={16} />
              {t('patch.undo')}
            </Button>
            <Button
              variant="ghost"
              disabled={!redoEntry || busy}
              title={
                redoEntry
                  ? t('patch.redoTitle', { summary: redoEntry.summary })
                  : t('patch.nothingToRedo')
              }
              aria-label={t('patch.redo')}
              onClick={() => void doHistory('redo')}
            >
              <RedoIcon size={16} />
              {t('patch.redo')}
            </Button>
          </>
        ) : null}
        <span className={panel.spacer} />
        {total > 0 && !noShow ? (
          <div
            className={styles.viewToggle}
            role="group"
            aria-label={t('patchView.toggle')}
            data-testid="patch-view-toggle"
          >
            {(['list', 'universes'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={`${styles.viewButton} ${view === kind ? styles.viewActive : ''}`}
                aria-pressed={view === kind}
                data-view={kind}
                onClick={() => setView(kind)}
              >
                {t(kind === 'list' ? 'patchView.list' : 'patchView.universesView')}
              </button>
            ))}
          </div>
        ) : null}
        <span className={panel.muted} aria-live="polite">
          {t('patch.summary', { count: total, total, selected: selectedRows.length })}
          {conflictCount > 0 ? (
            <strong className={styles.conflictCount}>
              {' · '}
              {t('patch.conflicts', { count: conflictCount })}
            </strong>
          ) : null}
        </span>
      </div>
      {total > 0 && view === 'list' ? (
        <p className={styles.hint}>{canEdit ? t('patch.editHint') : t('patchEdit.readOnlyHint')}</p>
      ) : null}
      {body}

      {canEdit ? (
        <>
          <AddFixturesDialog
            open={dialog === 'add'}
            onOpenChange={(open) => setDialog(open ? 'add' : null)}
          />
          <MvrImportDialog
            open={dialog === 'mvr'}
            onOpenChange={(open) => setDialog(open ? 'mvr' : null)}
          />
          <PatchSequentialDialog
            open={dialog === 'patch'}
            onOpenChange={(open) => setDialog(open ? 'patch' : null)}
            rows={selectedRows}
            run={run}
          />
          <RenumberDialog
            open={dialog === 'renumber'}
            onOpenChange={(open) => setDialog(open ? 'renumber' : null)}
            rows={selectedRows}
            run={run}
          />
          <FixtureEditDialog
            open={editRow !== null}
            onOpenChange={(open) => !open && setEditId(null)}
            row={editRow}
            modes={editModes}
            run={run}
          />
          <ConfirmDialog
            open={dialog === 'delete'}
            onOpenChange={(open) => setDialog(open ? 'delete' : null)}
            title={t('patch.deleteTitle', { count: selectedRows.length })}
            message={t('patch.deleteMessage', {
              names:
                selectedRows
                  .slice(0, 5)
                  .map((r) => `${r.number} ${r.name}`)
                  .join(', ') +
                (selectedRows.length > 5
                  ? ` ${t('rig.andMore', { count: selectedRows.length - 5 })}`
                  : ''),
            })}
            confirmLabel={t('patch.delete')}
            danger
            busy={busy}
            onConfirm={() => void deleteSelected()}
          />
        </>
      ) : null}
    </div>
  );
}

export const patchPanel = definePanel({
  id: 'patch',
  titleKey: 'patch.panelTitle',
  descriptionKey: 'patch.panelDescription',
  icon: TableIcon,
  component: PatchPanel,
  permission: 'show.view',
  singleton: true,
});
