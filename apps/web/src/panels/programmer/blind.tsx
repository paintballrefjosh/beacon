import { programmerCommitBlind, programmerSetTarget } from '@beacon/core';
import type { BlindTarget, CueId, CuelistId, PresetId } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { LiveCommand } from '../../api/live-command.js';
import {
  useCuelist,
  useCuelists,
  usePresetCategories,
  usePresets,
  useProgramRun,
} from '../../api/program.js';
import { categoryName } from '../../lib/preset-categories.js';
import { errorMessage } from '../../lib/errors.js';
import { cueFocus } from '../../state/cue-focus.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { ConfirmDialog } from '../../ui/dialog.js';
import { BRIEF_TOAST_MS, useToast } from '../../ui/toast.js';
import styles from '../programmer.module.css';

type Kind = 'none' | 'cue' | 'preset';

const kindOf = (target: BlindTarget | null): Kind => target?.kind ?? 'none';

export interface BlindBarProps {
  target: BlindTarget | null;
  hasValues: boolean;
  canEdit: boolean;
  run: LiveCommand;
}

/**
 * The blind banner and target picker: blind edits are staged (previewed, never output) and
 * written into a cue of a cuelist or into a preset with "Commit to target".
 */
export function BlindBar({ target, hasValues, canEdit, run }: BlindBarProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const program = useProgramRun();
  const cuelists = useCuelists();
  const presets = usePresets();
  const categories = usePresetCategories();
  const [kind, setKind] = useState<Kind>(kindOf(target));
  const [cuelistId, setCuelistId] = useState<string>(
    target?.kind === 'cue' ? target.cuelistId : (cueFocus.get().cuelistId ?? ''),
  );
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  // Follow a target set from elsewhere (another window, the API).
  useEffect(() => {
    setKind(kindOf(target));
    if (target?.kind === 'cue') setCuelistId(target.cuelistId);
  }, [target]);

  const lists = cuelists.data ?? [];
  const browsedId = lists.find((l) => l.id === cuelistId)?.id ?? lists[0]?.id ?? '';
  const cuelist = useCuelist(kind === 'cue' && browsedId !== '' ? browsedId : null);
  const cues = cuelist.data?.cues ?? [];
  const presetList = presets.data ?? [];

  const setTarget = (next: BlindTarget | null) => {
    void run(programmerSetTarget, { target: next });
  };

  const label = (() => {
    if (target?.kind === 'cue') {
      const list = lists.find((l) => l.id === target.cuelistId);
      const cue = (list?.id === cuelist.data?.id ? cues : []).find((c) => c.id === target.cueId);
      return t('programmer.targetCue', {
        number: cue?.number ?? '?',
        cuelist: list?.name ?? '?',
      });
    }
    if (target?.kind === 'preset') {
      const preset = presetList.find((p) => p.id === target.presetId);
      return t('programmer.targetPreset', { name: preset?.name ?? '?' });
    }
    return t('programmer.noTarget');
  })();

  const commit = async () => {
    setBusy(true);
    try {
      const result = await program(programmerCommitBlind, {});
      setConfirm(false);
      toast.push({
        kind: 'success',
        durationMs: BRIEF_TOAST_MS,
        message:
          result.target.kind === 'cue'
            ? t('programmer.committedCue', { number: result.target.cue.number })
            : t('programmer.committedPreset', { name: result.target.preset.name }),
      });
    } catch (error) {
      setConfirm(false);
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.blindBar} role="group" aria-label={t('programmer.blindTarget')}>
      <label className={styles.inlineField}>
        <span>{t('programmer.targetKind')}</span>
        <select
          className={controls.select}
          value={kind}
          disabled={!canEdit}
          onChange={(event) => {
            const next = event.target.value as Kind;
            setKind(next);
            if (next === 'none') setTarget(null);
          }}
        >
          <option value="none">{t('programmer.targetNone')}</option>
          <option value="cue">{t('programmer.targetKindCue')}</option>
          <option value="preset">{t('programmer.targetKindPreset')}</option>
        </select>
      </label>
      {kind === 'cue' ? (
        <>
          <label className={styles.inlineField}>
            <span>{t('programmer.recordCuelist')}</span>
            <select
              className={controls.select}
              value={browsedId}
              disabled={!canEdit}
              onChange={(event) => setCuelistId(event.target.value)}
            >
              {lists.map((list) => (
                <option key={list.id} value={list.id}>
                  {list.number} {list.name}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.inlineField}>
            <span>{t('programmer.targetCueLabel')}</span>
            <select
              className={controls.select}
              value={target?.kind === 'cue' && target.cuelistId === browsedId ? target.cueId : ''}
              disabled={!canEdit}
              onChange={(event) => {
                if (event.target.value !== '') {
                  setTarget({
                    kind: 'cue',
                    cuelistId: browsedId as CuelistId,
                    cueId: event.target.value as CueId,
                  });
                }
              }}
            >
              <option value="">{t('programmer.pickCue')}</option>
              {cues.map((cue) => (
                <option key={cue.id} value={cue.id}>
                  {cue.number} {cue.name}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : null}
      {kind === 'preset' ? (
        <label className={styles.inlineField}>
          <span>{t('programmer.targetPresetLabel')}</span>
          <select
            className={controls.select}
            value={target?.kind === 'preset' ? target.presetId : ''}
            disabled={!canEdit}
            onChange={(event) => {
              if (event.target.value !== '') {
                setTarget({ kind: 'preset', presetId: event.target.value as PresetId });
              }
            }}
          >
            <option value="">{t('programmer.pickPreset')}</option>
            {presetList.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {categoryName(categories.data, preset.category)} {preset.number} {preset.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <span className={styles.spacer} />
      <span className={styles.targetLabel}>{label}</span>
      <Button
        variant="primary"
        size="touch"
        disabled={!canEdit || target === null || !hasValues || busy}
        onClick={() => setConfirm(true)}
      >
        {t('programmer.commit')}
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t('programmer.commitTitle')}
        message={t('programmer.commitMessage', { target: label })}
        confirmLabel={t('programmer.commit')}
        danger
        busy={busy}
        onConfirm={() => void commit()}
      />
    </div>
  );
}
