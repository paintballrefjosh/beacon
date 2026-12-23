import {
  presetApprove,
  presetCategoryCreate,
  presetCategoryDelete,
  presetCategoryReorder,
  presetCategoryUpdate,
  presetDelete,
  presetDuplicate,
  presetUnapprove,
  presetUpdate,
} from '@beacon/core';
import type { Preset, PresetCategory, PresetFamily } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent, KeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import {
  useCuelistsWithCues,
  usePresetCategories,
  usePresets,
  useProgramRun,
} from '../api/program.js';
import { useEditTarget } from '../api/edit-target.js';
import { usePresetMarks } from '../api/limits.js';
import { useSelectionAssignments } from '../api/selection-assignments.js';
import { useFixtures, useProfiles } from '../api/rig.js';
import { useCan } from '../api/session.js';
import { parsePoolNumber } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import {
  FALLBACK_CATEGORIES,
  FAMILY_ORDER,
  UNCATEGORIZED,
  groupPresets,
} from '../lib/preset-categories.js';
import { countPresetReferences } from '../lib/preset-refs.js';
import { presetFits, presetPreview, splitSwatchBackground } from '../lib/preset-preview.js';
import type { PresetPreview } from '../lib/preset-preview.js';
import { useWatchChanges } from '../state/change-watch.js';
import { useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import { ApprovedMark, LimitMark } from '../ui/limit-mark.js';
import { useLongPress } from '../ui/long-press.js';
import panel from '../ui/panel.module.css';
import { PresetIcon } from '../ui/program-icons.js';
import { SetMark } from '../ui/set-mark.js';
import { useToast } from '../ui/toast.js';
import { definePanel } from './panel-definition.js';
import { usePresetActions } from './preset-actions.js';
import { PresetPreviewView, previewLines } from './preset-preview.js';
import { RecordPresetDialog } from './preset-record-dialog.js';
import styles from './pool.module.css';

type DialogState =
  | { kind: 'edit'; preset: Preset }
  | { kind: 'delete'; preset: Preset }
  | { kind: 'update'; preset: Preset }
  | { kind: 'category'; category: PresetCategory | null }
  | { kind: 'deleteCategory'; category: PresetCategory }
  | null;

type MenuState =
  | { x: number; y: number; kind: 'preset'; preset: Preset }
  | { x: number; y: number; kind: 'category'; category: PresetCategory }
  | null;

/** Is this the key press that opens a context menu from the keyboard? */
const opensMenu = (event: KeyboardEvent): boolean =>
  event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');

/** Where a keyboard-opened menu appears: just under the element. */
function anchorOf(element: HTMLElement): { x: number; y: number } {
  const rect = element.getBoundingClientRect();
  return { x: rect.left + 12, y: rect.bottom - 8 };
}

interface PresetTileProps {
  preset: Preset;
  preview: PresetPreview | undefined;
  picked: boolean;
  /** Has values for the selected fixtures (else dimmed and not applied on a tap). */
  fits: boolean;
  /** The edit target uses this preset for a selected fixture. */
  assigned: boolean;
  /** Nothing is selected: shown greyed out, a tap does nothing (the menu still opens). */
  idle: boolean;
  canEdit: boolean;
  /** The limits that would hold some of it back on some lights. */
  mark: string | undefined;
  onSelect: () => void;
  onMenu: (x: number, y: number) => void;
  onEdit: () => void;
}

/** One tile of the pool: a tap applies or picks it, a right-click or long press opens its menu. */
function PresetTile(props: PresetTileProps) {
  const { t } = useTranslation();
  const { preset, preview, canEdit } = props;
  const longPress = useLongPress(props.onMenu);
  return (
    <button
      type="button"
      className={`${styles.tile} ${styles.presetTile} ${props.picked ? styles.active : ''} ${
        props.fits && !props.idle ? '' : styles.unfit
      } ${props.assigned ? styles.assigned : ''}`}
      data-assigned={props.assigned ? 'true' : undefined}
      aria-pressed={props.picked}
      aria-disabled={props.fits && !props.idle ? undefined : true}
      aria-haspopup={canEdit ? 'menu' : undefined}
      data-number={preset.number}
      data-scope={preset.scope}
      title={
        props.fits
          ? [
              `${preset.number} ${preset.name}`,
              t(`presets.scope.${preset.scope}`),
              ...(preview ? previewLines(t, preview) : []),
            ].join('\n')
          : t('presets.noValues')
      }
      onClick={props.idle ? undefined : props.onSelect}
      onContextMenu={(event) => {
        if (!canEdit) return;
        event.preventDefault();
        props.onMenu(event.clientX, event.clientY);
      }}
      onKeyDown={(event) => {
        if (event.key === 'F2' && canEdit) {
          event.preventDefault();
          props.onEdit();
        } else if (opensMenu(event) && canEdit) {
          event.preventDefault();
          const at = anchorOf(event.currentTarget);
          props.onMenu(at.x, at.y);
        }
      }}
      {...longPress}
    >
      <span
        className={styles.bar}
        style={
          preview && preview.colors.length > 0
            ? { background: splitSwatchBackground(preview.colors) }
            : undefined
        }
        aria-hidden="true"
      />
      <span className={styles.number}>{preset.number}</span>
      <span className={styles.name}>{preset.name}</span>
      {preview ? <PresetPreviewView preview={preview} /> : null}
      <span className={styles.tags}>
        {props.mark ? (
          <LimitMark label={t('limits.mark.preset', { rules: props.mark })} />
        ) : preset.approved ? (
          <ApprovedMark by={preset.approved.by} />
        ) : null}
        <span className={styles.scope}>{t(`presets.scope.${preset.scope}`)}</span>
      </span>
    </button>
  );
}

/** Presets pool: tiles per category (SPEC §4.6, §10.2). */
function PresetsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const canManage = can('show.manage');
  const canApprove = can('limits.manage');
  const history = useProgramHistory();
  const presets = usePresets();
  const marks = usePresetMarks(presets.data);
  const categoriesQuery = usePresetCategories();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const run = useProgramRun();
  const toast = useToast();
  const actions = usePresetActions();
  const target = useEditTarget();
  const selection = useFixtureSelection();
  const assignments = useSelectionAssignments();
  const [tab, setTab] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [menu, setMenu] = useState<MenuState>(null);
  useWatchChanges({ entity: 'preset' });
  useWatchChanges({ entity: 'presetCategory' });

  const categories: readonly PresetCategory[] = categoriesQuery.data ?? FALLBACK_CATEGORIES;
  const byCategory = useMemo(() => groupPresets(presets.data ?? []), [presets.data]);
  // What each tile previews; the rig only adds color wheel tables and modes, so a rig that has
  // not loaded still gives the emitter, position and intensity previews.
  const previews = useMemo(() => {
    const fixtureById = new Map((fixtures.data ?? []).map((f) => [f.id as string, f]));
    const profileById = new Map((profiles.data ?? []).map((p) => [p.id as string, p]));
    return new Map(
      (presets.data ?? []).map((p) => [p.id, presetPreview(p, fixtureById, profileById)]),
    );
  }, [presets.data, fixtures.data, profiles.data]);
  const known = useMemo(() => new Set(categories.map((c) => c.id)), [categories]);
  // Presets whose category is gone (a venue preset made in another show) get a tab of their own.
  const orphans = useMemo(
    () => (presets.data ?? []).filter((p) => !known.has(p.category)),
    [presets.data, known],
  );
  const tabs: { id: string; name: string; category: PresetCategory | null }[] = [
    ...categories.map((c) => ({ id: c.id, name: c.name, category: c })),
    ...(orphans.length > 0
      ? [{ id: UNCATEGORIZED, name: t('presets.uncategorized'), category: null }]
      : []),
  ];

  /** A tab with a preset the edit target uses for a selected fixture. */
  const tabSet = (id: string): boolean =>
    (id === UNCATEGORIZED ? orphans : (byCategory.get(id) ?? [])).some((p) =>
      assignments.presetIds.has(p.id),
    );
  const countOf = (id: string): number =>
    id === UNCATEGORIZED ? orphans.length : (byCategory.get(id)?.length ?? 0);
  const firstFilled = tabs.find((c) => countOf(c.id) > 0);
  const current: string =
    tab !== null && tabs.some((c) => c.id === tab)
      ? tab
      : (firstFilled?.id ?? tabs[0]?.id ?? 'All');
  const currentName = tabs.find((c) => c.id === current)?.name ?? current;
  const tiles =
    current === UNCATEGORIZED
      ? [...orphans].sort((a, b) => a.number - b.number)
      : (byCategory.get(current) ?? []);
  const pickedPreset = tiles.find((p) => p.id === picked) ?? null;

  const fixtureMap = useMemo(
    () => new Map((fixtures.data ?? []).map((f) => [f.id as string, f])),
    [fixtures.data],
  );
  const fits = (preset: Preset) => presetFits(preset, selection, fixtureMap);

  const onTile = (preset: Preset) => {
    if (selection.length === 0 || !fits(preset)) return;
    if (actions.apply) {
      void actions.apply(preset);
    } else {
      setPicked((id) => (id === preset.id ? null : preset.id));
    }
  };

  const reason = actions.unavailableReason ?? undefined;

  const duplicate = async (preset: Preset) => {
    try {
      const copy = await run(presetDuplicate, { presetId: preset.id });
      toast.push({ kind: 'success', message: t('presets.duplicated', { name: copy.name }) });
    } catch (e) {
      toast.push({ kind: 'error', message: errorMessage(t, e) });
    }
  };

  const approve = async (preset: Preset, on: boolean) => {
    try {
      await run(on ? presetApprove : presetUnapprove, { presetId: preset.id });
      toast.push({
        kind: 'success',
        message: t(on ? 'presets.approvedToast' : 'presets.unapprovedToast', { name: preset.name }),
      });
    } catch (e) {
      toast.push({ kind: 'error', message: errorMessage(t, e) });
    }
  };

  const moveCategory = async (category: PresetCategory, direction: -1 | 1) => {
    const ids = categories.map((c) => c.id);
    const at = ids.indexOf(category.id);
    const to = at + direction;
    if (at < 0 || to < 0 || to >= ids.length) return;
    [ids[at], ids[to]] = [ids[to] as string, ids[at] as string];
    try {
      await run(presetCategoryReorder, { categoryIds: ids });
    } catch (e) {
      toast.push({ kind: 'error', message: errorMessage(t, e) });
    }
  };

  /** Why Apply cannot run right now (a tooltip on the disabled item), if it cannot. */
  const applyReason = (preset: Preset): string | undefined => {
    if (!actions.apply) return reason;
    if (selection.length === 0) return t('presets.selectFirst');
    if (!fits(preset)) return t('presets.noValues');
    if (target.blocked === 'locked') return t('editTarget.locked');
    if (target.blocked === 'selectOne') return t('editTarget.many');
    return undefined;
  };

  const presetMenu = (preset: Preset): ContextMenuItem[] => {
    const why = applyReason(preset);
    return [
      {
        id: 'apply',
        label: t('presets.menu.apply'),
        disabled: why !== undefined,
        ...(why !== undefined ? { title: why } : {}),
        onSelect: () => void actions.apply?.(preset),
      },
      {
        id: 'edit',
        label: t('presets.menu.edit'),
        shortcut: 'F2',
        separatorBefore: true,
        disabled: !canEdit,
        onSelect: () => setDialog({ kind: 'edit', preset }),
      },
      {
        id: 'update',
        label: t('presets.menu.update'),
        disabled: !actions.record,
        ...(reason ? { title: reason } : {}),
        onSelect: () => setDialog({ kind: 'update', preset }),
      },
      {
        id: 'duplicate',
        label: t('presets.menu.duplicate'),
        disabled: !canEdit,
        onSelect: () => void duplicate(preset),
      },
      ...(canApprove
        ? [
            {
              id: 'approve',
              label: t(preset.approved ? 'presets.menu.unapprove' : 'presets.menu.approve'),
              separatorBefore: true,
              onSelect: () => void approve(preset, !preset.approved),
            },
          ]
        : []),
      {
        id: 'delete',
        label: t('presets.menu.delete'),
        separatorBefore: true,
        disabled: !canEdit,
        onSelect: () => setDialog({ kind: 'delete', preset }),
      },
    ];
  };

  const categoryMenu = (category: PresetCategory): ContextMenuItem[] => {
    const at = categories.findIndex((c) => c.id === category.id);
    return [
      {
        id: 'edit',
        label: t('presets.menu.editCategory'),
        onSelect: () => setDialog({ kind: 'category', category }),
      },
      {
        id: 'left',
        label: t('presets.menu.moveLeft'),
        disabled: at <= 0,
        onSelect: () => void moveCategory(category, -1),
      },
      {
        id: 'right',
        label: t('presets.menu.moveRight'),
        disabled: at < 0 || at >= categories.length - 1,
        onSelect: () => void moveCategory(category, 1),
      },
      {
        id: 'delete',
        label: t('presets.menu.deleteCategory'),
        separatorBefore: true,
        disabled: categories.length <= 1,
        onSelect: () => setDialog({ kind: 'deleteCategory', category }),
      },
    ];
  };

  let body;
  if (presets.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (presets.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (tiles.length === 0) {
    body = (
      <div className={panel.empty}>
        <p>{t('presets.empty', { category: currentName })}</p>
      </div>
    );
  } else {
    body = (
      <div
        className={styles.pool}
        role="tabpanel"
        aria-label={t('presets.poolLabel', { category: currentName })}
      >
        {tiles.map((preset) => (
          <PresetTile
            key={preset.id}
            preset={preset}
            preview={previews.get(preset.id)}
            picked={preset.id === picked}
            fits={fits(preset)}
            assigned={assignments.presetIds.has(preset.id)}
            idle={selection.length === 0}
            canEdit={canEdit}
            mark={marks.get(preset.id)}
            onSelect={() => onTile(preset)}
            onMenu={(x, y) => canEdit && setMenu({ x, y, kind: 'preset', preset })}
            onEdit={() => setDialog({ kind: 'edit', preset })}
          />
        ))}
      </div>
    );
  }

  return (
    <div className={panel.root} onKeyDown={history.onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('presets.toolbar')}>
        <span title={reason}>
          <Button
            variant="primary"
            size="touch"
            disabled={!actions.apply || !pickedPreset}
            onClick={() => pickedPreset && void actions.apply?.(pickedPreset)}
          >
            {t('presets.apply')}
          </Button>
        </span>
        <span title={reason}>
          <Button
            size="touch"
            disabled={!actions.record || !canEdit}
            onClick={() =>
              void actions.record?.(
                current === UNCATEGORIZED ? 'All' : current,
                pickedPreset ?? undefined,
              )
            }
          >
            {t('presets.record')}
          </Button>
        </span>
        {canEdit ? (
          <>
            <span className={styles.divider} aria-hidden="true" />
            <HistoryButtons history={history} />
          </>
        ) : null}
        <span className={panel.spacer} />
        <span className={panel.muted} aria-live="polite">
          {t('presets.summary', { count: presets.data?.length ?? 0 })}
        </span>
      </div>
      <div className={styles.tabRow}>
        <div className={styles.tabs} role="tablist" aria-label={t('presets.categories')}>
          {tabs.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              className={styles.tab}
              aria-selected={entry.id === current}
              aria-haspopup={canManage && entry.category ? 'menu' : undefined}
              data-category={entry.id}
              onClick={() => {
                setTab(entry.id);
                setPicked(null);
              }}
              onContextMenu={(event) => {
                if (!canManage || !entry.category) return;
                event.preventDefault();
                setMenu({
                  x: event.clientX,
                  y: event.clientY,
                  kind: 'category',
                  category: entry.category,
                });
              }}
              onKeyDown={(event) => {
                if (canManage && entry.category && opensMenu(event)) {
                  event.preventDefault();
                  setMenu({
                    ...anchorOf(event.currentTarget),
                    kind: 'category',
                    category: entry.category,
                  });
                }
              }}
            >
              <SetMark on={tabSet(entry.id)}>{entry.name}</SetMark>
              <span className={styles.count}>{countOf(entry.id)}</span>
            </button>
          ))}
        </div>
        {canManage ? (
          <button
            type="button"
            className={`${styles.tab} ${styles.tabAdd}`}
            aria-label={t('presets.addCategory')}
            title={t('presets.addCategory')}
            onClick={() => setDialog({ kind: 'category', category: null })}
          >
            +
          </button>
        ) : null}
      </div>
      {canEdit ? <p className={styles.hint}>{t('presets.hint')}</p> : null}
      {body}
      {actions.dialog}

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={
            menu.kind === 'preset'
              ? t('presets.menu.presetLabel', { name: menu.preset.name })
              : t('presets.menu.categoryLabel', { name: menu.category.name })
          }
          items={menu.kind === 'preset' ? presetMenu(menu.preset) : categoryMenu(menu.category)}
          onClose={() => setMenu(null)}
        />
      ) : null}

      {canEdit ? (
        <>
          <EditPresetDialog
            preset={dialog?.kind === 'edit' ? dialog.preset : null}
            categories={categories}
            onClose={() => setDialog(null)}
            onDelete={(preset) => setDialog({ kind: 'delete', preset })}
          />
          <DeletePresetDialog
            preset={dialog?.kind === 'delete' ? dialog.preset : null}
            onClose={() => setDialog(null)}
          />
          <RecordPresetDialog
            open={dialog?.kind === 'update'}
            over={dialog?.kind === 'update' ? dialog.preset : undefined}
            onClose={() => setDialog(null)}
          />
        </>
      ) : null}
      {canManage ? (
        <>
          <CategoryDialog
            open={dialog?.kind === 'category'}
            category={dialog?.kind === 'category' ? dialog.category : null}
            onClose={() => setDialog(null)}
            onSaved={(id) => setTab(id)}
          />
          <DeleteCategoryDialog
            category={dialog?.kind === 'deleteCategory' ? dialog.category : null}
            categories={categories}
            count={dialog?.kind === 'deleteCategory' ? countOf(dialog.category.id) : 0}
            onClose={() => setDialog(null)}
            onDeleted={() => setTab(null)}
          />
        </>
      ) : null}
    </div>
  );
}

function EditPresetDialog(props: {
  preset: Preset | null;
  categories: readonly PresetCategory[];
  onClose: () => void;
  onDelete: (preset: Preset) => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const { preset } = props;
  const [name, setName] = useState('');
  const [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (preset) {
      setName(preset.name);
      setNumber(String(preset.number));
      setError(null);
    }
  }, [preset]);

  const parsedNumber = parsePoolNumber(number);
  const valid = name.trim() !== '' && parsedNumber !== null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!preset || !valid || parsedNumber === null) return;
    setBusy(true);
    setError(null);
    try {
      await run(presetUpdate, {
        presetId: preset.id,
        ...(name.trim() !== preset.name ? { name: name.trim() } : {}),
        ...(parsedNumber !== preset.number ? { number: parsedNumber } : {}),
      });
      props.onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={preset !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t('presets.editTitle', { name: preset?.name ?? '' })}
      description={
        preset
          ? t('presets.editDescription', {
              category:
                props.categories.find((c) => c.id === preset.category)?.name ?? preset.category,
              scope: t(`presets.scope.${preset.scope}`),
            })
          : undefined
      }
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <Field
          label={t('presets.name')}
          error={name.trim() === '' ? t('presets.nameRequired') : undefined}
        >
          <input
            className={controls.input}
            value={name}
            maxLength={200}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={t('presets.number')}
          hint={t('presets.numberHint')}
          error={parsedNumber === null ? t('presets.numberInvalid') : undefined}
        >
          <input
            className={controls.input}
            value={number}
            inputMode="numeric"
            onChange={(event) => setNumber(event.target.value)}
          />
        </Field>
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={styles.dialogActions}>
          <Button size="touch" variant="danger" onClick={() => preset && props.onDelete(preset)}>
            {t('presets.delete')}
          </Button>
          <div>
            <Button size="touch" onClick={props.onClose}>
              {t('common.cancel')}
            </Button>
            <Button size="touch" variant="primary" type="submit" disabled={busy || !valid}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}

function DeletePresetDialog(props: { preset: Preset | null; onClose: () => void }) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const toast = useToast();
  const { preset } = props;
  const [mode, setMode] = useState<'plain' | 'unlink'>('plain');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cuelists = useCuelistsWithCues(preset !== null);

  useEffect(() => {
    if (preset) {
      setMode('plain');
      setError(null);
    }
  }, [preset]);

  const used = useMemo(
    () => (preset && cuelists.data ? countPresetReferences(cuelists.data, preset.id) : null),
    [preset, cuelists.data],
  );

  const submit = async () => {
    if (!preset) return;
    setBusy(true);
    setError(null);
    try {
      const out = await run(presetDelete, { presetId: preset.id, mode });
      const { cues, cuelists: lists, entries } = out.references;
      if (cues === 0) {
        toast.push({ kind: 'success', message: t('presets.deleted', { name: preset.name }) });
      } else if (out.mode === 'unlink') {
        toast.push({
          kind: 'success',
          message: t('presets.deletedUnlinked', { name: preset.name, entries, cues, lists }),
        });
      } else {
        toast.push({
          kind: 'warning',
          message: t('presets.deletedDangling', { name: preset.name, cues, lists }),
          durationMs: 10_000,
        });
      }
      props.onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={preset !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t('presets.deleteTitle', { name: preset?.name ?? '' })}
      description={
        used === null
          ? t('presets.deleteMessage')
          : used.cues === 0
            ? t('presets.unused')
            : t('presets.usedBy', { count: used.cues, lists: used.cuelists })
      }
    >
      <div className={styles.choiceRow} role="radiogroup" aria-label={t('presets.deleteMode')}>
        <label className={styles.radio}>
          <input
            type="radio"
            name="preset-delete-mode"
            checked={mode === 'plain'}
            onChange={() => setMode('plain')}
          />
          <span>{t('presets.modePlain')}</span>
        </label>
        <label className={styles.radio}>
          <input
            type="radio"
            name="preset-delete-mode"
            checked={mode === 'unlink'}
            onChange={() => setMode('unlink')}
          />
          <span>{t('presets.modeUnlink')}</span>
        </label>
      </div>
      <p className={styles.hint}>
        {mode === 'plain' ? t('presets.modePlainHint') : t('presets.modeUnlinkHint')}
      </p>
      {error ? (
        <div className={controls.errorBanner} role="alert">
          {error}
        </div>
      ) : null}
      <div className={dialogStyles.footer}>
        <Button size="touch" onClick={props.onClose}>
          {t('common.cancel')}
        </Button>
        <Button size="touch" variant="danger" disabled={busy} onClick={() => void submit()}>
          {t('presets.delete')}
        </Button>
      </div>
    </Modal>
  );
}

/** Add a preset category, or rename one and change the value types it records by default. */
function CategoryDialog(props: {
  open: boolean;
  /** The category being edited; `null` creates one. */
  category: PresetCategory | null;
  onClose: () => void;
  onSaved: (categoryId: string) => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const { category } = props;
  const [name, setName] = useState('');
  const [families, setFamilies] = useState<ReadonlySet<PresetFamily>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setName(category?.name ?? '');
    setFamilies(new Set(category?.families ?? ['Intensity']));
    setError(null);
  }, [props.open, category]);

  const toggle = (family: PresetFamily) => {
    const next = new Set(families);
    if (next.has(family)) next.delete(family);
    else next.add(family);
    setFamilies(next);
  };
  const valid = name.trim() !== '' && families.size > 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    const chosen = FAMILY_ORDER.filter((f) => families.has(f));
    try {
      if (category) {
        await run(presetCategoryUpdate, {
          categoryId: category.id,
          name: name.trim(),
          families: chosen,
        });
        props.onSaved(category.id);
      } else {
        const made = await run(presetCategoryCreate, { name: name.trim(), families: chosen });
        props.onSaved(made.id);
      }
      props.onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={
        category
          ? t('presets.categoryEditTitle', { name: category.name })
          : t('presets.categoryNewTitle')
      }
      description={t('presets.categoryDescription')}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <Field
          label={t('presets.name')}
          error={name.trim() === '' ? t('presets.nameRequired') : undefined}
        >
          <input
            className={controls.input}
            value={name}
            maxLength={200}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Field
          label={t('presets.recordFamilies')}
          hint={t('presets.categoryFamiliesHint')}
          error={families.size === 0 ? t('presets.familiesRequired') : undefined}
        >
          <div className={styles.choiceWrap} role="group" aria-label={t('presets.recordFamilies')}>
            {FAMILY_ORDER.map((family) => (
              <label key={family} className={styles.radio}>
                <input
                  type="checkbox"
                  name="category-family"
                  value={family}
                  checked={families.has(family)}
                  onChange={() => toggle(family)}
                />
                <span>{t(`presets.family.${family}`)}</span>
              </label>
            ))}
          </div>
        </Field>
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button size="touch" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy || !valid}>
            {category ? t('common.save') : t('presets.categoryCreate')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Delete a category. An empty one is just removed; one that holds presets needs a category to
 * move them to (the presets are never deleted, so cues that use them keep working).
 */
function DeleteCategoryDialog(props: {
  category: PresetCategory | null;
  categories: readonly PresetCategory[];
  /** How many presets the category holds. */
  count: number;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const toast = useToast();
  const { category } = props;
  const others = props.categories.filter((c) => c.id !== category?.id);
  const [moveTo, setMoveTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (category) {
      setMoveTo(others[0]?.id ?? '');
      setError(null);
    }
    // The first other category is picked when the dialog opens.
  }, [category]);

  const submit = async () => {
    if (!category) return;
    setBusy(true);
    setError(null);
    try {
      const out = await run(presetCategoryDelete, {
        categoryId: category.id,
        ...(props.count > 0 ? { moveTo } : {}),
      });
      toast.push({
        kind: 'success',
        message:
          out.moved > 0
            ? t('presets.categoryDeletedMoved', {
                name: category.name,
                count: out.moved,
                target: others.find((c) => c.id === out.movedTo)?.name ?? '',
              })
            : t('presets.categoryDeleted', { name: category.name }),
      });
      props.onDeleted();
      props.onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={category !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t('presets.categoryDeleteTitle', { name: category?.name ?? '' })}
      description={
        props.count === 0
          ? t('presets.categoryDeleteEmpty')
          : t('presets.categoryDeleteUsed', { count: props.count })
      }
    >
      {props.count > 0 ? (
        <Field label={t('presets.categoryMoveTo')} hint={t('presets.categoryMoveHint')}>
          <select
            className={controls.select}
            value={moveTo}
            onChange={(event) => setMoveTo(event.target.value)}
          >
            {others.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
      ) : null}
      {error ? (
        <div className={controls.errorBanner} role="alert">
          {error}
        </div>
      ) : null}
      <div className={dialogStyles.footer}>
        <Button size="touch" onClick={props.onClose}>
          {t('common.cancel')}
        </Button>
        <Button
          size="touch"
          variant="danger"
          disabled={busy || (props.count > 0 && moveTo === '')}
          onClick={() => void submit()}
        >
          {props.count > 0 ? t('presets.categoryMoveAndDelete') : t('presets.categoryDelete')}
        </Button>
      </div>
    </Modal>
  );
}

export const presetsPanel = definePanel({
  id: 'presets',
  titleKey: 'presets.panelTitle',
  descriptionKey: 'presets.panelDescription',
  icon: PresetIcon,
  component: PresetsPanel,
  permission: 'program.edit',
  singleton: true,
  tabMark: PresetsTabMark,
});

/** The Presets tab is underlined when a selected fixture uses a preset (SPEC §10.2). */
function PresetsTabMark(props: { children: ReactNode }) {
  const assignments = useSelectionAssignments();
  return <SetMark on={assignments.presetIds.size > 0}>{props.children}</SetMark>;
}
