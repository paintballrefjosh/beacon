import { PRESET_CATEGORIES, presetDelete, presetUpdate } from '@beacon/core';
import type { Preset, PresetCategory } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useCuelistsWithCues, usePresets, useProgramRun } from '../api/program.js';
import { useCan } from '../api/session.js';
import { parsePoolNumber } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import { presetSwatch } from '../lib/program-colors.js';
import { countPresetReferences } from '../lib/preset-refs.js';
import { useWatchChanges } from '../state/change-watch.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import panel from '../ui/panel.module.css';
import { PresetIcon } from '../ui/program-icons.js';
import { useToast } from '../ui/toast.js';
import { definePanel } from './panel-definition.js';
import { usePresetActions } from './preset-actions.js';
import styles from './pool.module.css';

type DialogState = { kind: 'edit'; preset: Preset } | { kind: 'delete'; preset: Preset } | null;

/** Presets pool: tiles per category (SPEC §4.6, §10.2). */
function PresetsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const history = useProgramHistory();
  const presets = usePresets();
  const actions = usePresetActions();
  const [tab, setTab] = useState<PresetCategory | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  useWatchChanges({ entity: 'preset' });

  const byCategory = useMemo(() => {
    const map = new Map<PresetCategory, Preset[]>(PRESET_CATEGORIES.map((c) => [c, []]));
    for (const preset of presets.data ?? []) map.get(preset.category)?.push(preset);
    for (const list of map.values()) {
      list.sort((a, b) => a.scope.localeCompare(b.scope) || a.number - b.number);
    }
    return map;
  }, [presets.data]);

  const firstFilled = PRESET_CATEGORIES.find((c) => (byCategory.get(c)?.length ?? 0) > 0);
  const current: PresetCategory = tab ?? firstFilled ?? 'Intensity';
  const tiles = byCategory.get(current) ?? [];
  const pickedPreset = tiles.find((p) => p.id === picked) ?? null;

  const onTile = (preset: Preset) => {
    if (editMode && canEdit) {
      setDialog({ kind: 'edit', preset });
    } else if (actions.apply) {
      void actions.apply(preset);
    } else {
      setPicked((id) => (id === preset.id ? null : preset.id));
    }
  };

  const reason = actions.unavailableReason ?? undefined;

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
        <p>{t('presets.empty', { category: t(`presets.category.${current}`) })}</p>
      </div>
    );
  } else {
    body = (
      <div
        className={styles.pool}
        role="tabpanel"
        aria-label={t('presets.poolLabel', { category: t(`presets.category.${current}`) })}
      >
        {tiles.map((preset) => {
          const swatch = presetSwatch(preset);
          const isPicked = preset.id === picked;
          return (
            <button
              key={preset.id}
              type="button"
              className={`${styles.tile} ${isPicked ? styles.active : ''} ${editMode ? styles.editing : ''}`}
              aria-pressed={editMode ? undefined : isPicked}
              data-number={preset.number}
              data-scope={preset.scope}
              title={editMode ? t('presets.editTile', { name: preset.name }) : undefined}
              onClick={() => onTile(preset)}
              onKeyDown={(event) => {
                if (event.key === 'F2' && canEdit) {
                  event.preventDefault();
                  setDialog({ kind: 'edit', preset });
                }
              }}
            >
              <span
                className={styles.bar}
                style={swatch ? { background: swatch } : undefined}
                aria-hidden="true"
              />
              <span className={styles.number}>{preset.number}</span>
              <span className={styles.name}>{preset.name}</span>
              <span className={styles.meta}>
                {swatch ? (
                  <span
                    className={styles.swatch}
                    style={{ background: swatch }}
                    role="img"
                    aria-label={t('presets.swatch', { color: swatch })}
                  />
                ) : null}
                <span className={styles.scope}>{t(`presets.scope.${preset.scope}`)}</span>
              </span>
            </button>
          );
        })}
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
            onClick={() => void actions.record?.(current, pickedPreset ?? undefined)}
          >
            {t('presets.record')}
          </Button>
        </span>
        {canEdit ? (
          <>
            <Button
              size="touch"
              aria-pressed={editMode}
              className={editMode ? styles.active : ''}
              onClick={() => setEditMode((on) => !on)}
            >
              {t('presets.editMode')}
            </Button>
            <span className={styles.divider} aria-hidden="true" />
            <HistoryButtons history={history} />
          </>
        ) : null}
        <span className={panel.spacer} />
        <span className={panel.muted} aria-live="polite">
          {t('presets.summary', { count: presets.data?.length ?? 0 })}
        </span>
      </div>
      <div className={styles.tabs} role="tablist" aria-label={t('presets.categories')}>
        {PRESET_CATEGORIES.map((category) => (
          <button
            key={category}
            type="button"
            role="tab"
            className={styles.tab}
            aria-selected={category === current}
            onClick={() => {
              setTab(category);
              setPicked(null);
            }}
          >
            {t(`presets.category.${category}`)}
            <span className={styles.count}>{byCategory.get(category)?.length ?? 0}</span>
          </button>
        ))}
      </div>
      {canEdit && editMode ? <p className={styles.hint}>{t('presets.editHint')}</p> : null}
      {body}
      {actions.dialog}

      {canEdit ? (
        <>
          <EditPresetDialog
            preset={dialog?.kind === 'edit' ? dialog.preset : null}
            onClose={() => setDialog(null)}
            onDelete={(preset) => setDialog({ kind: 'delete', preset })}
          />
          <DeletePresetDialog
            preset={dialog?.kind === 'delete' ? dialog.preset : null}
            onClose={() => setDialog(null)}
          />
        </>
      ) : null}
    </div>
  );
}

function EditPresetDialog(props: {
  preset: Preset | null;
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
              category: t(`presets.category.${preset.category}`),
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

export const presetsPanel = definePanel({
  id: 'presets',
  titleKey: 'presets.panelTitle',
  descriptionKey: 'presets.panelDescription',
  icon: PresetIcon,
  component: PresetsPanel,
  permission: 'program.edit',
  singleton: true,
});
