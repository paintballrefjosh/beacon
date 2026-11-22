import { cueUpdateFromProgrammer, programmerClear } from '@beacon/core';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLiveCommand } from '../api/live-command.js';
import { useProgrammer } from '../api/programmer.js';
import { useCuelist, usePresets, useProgramRun } from '../api/program.js';
import { useFixtures, useProfiles } from '../api/rig.js';
import { useCan, useMe } from '../api/session.js';
import { buildProgrammerLook } from '../lib/cue-look.js';
import { errorMessage } from '../lib/errors.js';
import { useCueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog } from '../ui/dialog.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { CueContents } from './cue-contents.js';
import { RecordCueDialog } from './programmer/record.js';
import styles from './live-view.module.css';

const FADE_CHOICES = [0, 1, 2, 5] as const;

/** How many values (and effects) the programmer holds: what a clear or a record would act on. */
export function useProgrammerHeld(): { values: number; effects: number } {
  const buffer = useProgrammer();
  return useMemo(
    () => ({
      values: Object.values(buffer?.values ?? {}).reduce(
        (n, own) => n + Object.keys(own).length,
        0,
      ),
      effects: buffer?.effects.length ?? 0,
    }),
    [buffer],
  );
}

/**
 * The Live tab: the manual overrides (your programmer) shown like a cue, fixtures by parameters
 * with their values and the effects, plus the way back. Clear releases everything set by hand
 * (over a chosen fade) so the lights return to what is next in the priority list; Record writes
 * it into a new cue, or into the selected cue.
 *
 * The server only exposes the programmer of the signed-in user, so this is always "your"
 * programmer; other users' programmers are not visible here.
 */
export function LiveView() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const me = useMe();
  const live = useLiveCommand();
  const program = useProgramRun();
  const toast = useToast();
  const buffer = useProgrammer();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const presets = usePresets();
  const focus = useCueFocus();
  const focusedCuelist = useCuelist(focus.cuelistId);
  const [fade, setFade] = useState<number>(0);
  const [recording, setRecording] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [busy, setBusy] = useState(false);

  const held = useProgrammerHeld();
  const hasProgrammed = held.values > 0 || held.effects > 0;
  const look = useMemo(
    () => buildProgrammerLook(buffer?.values ?? {}, fixtures.data ?? [], profiles.data ?? []),
    [buffer?.values, fixtures.data, profiles.data],
  );
  const presetById = useMemo(
    () => new Map((presets.data ?? []).map((preset) => [preset.id as string, preset])),
    [presets.data],
  );
  const selectedCue = focusedCuelist.data?.cues.find((cue) => cue.id === focus.cueId) ?? null;
  const blind = buffer?.mode === 'blind';

  const clear = () => {
    void live(programmerClear, fade > 0 ? { fadeSec: fade } : {});
  };

  const updateCue = async () => {
    if (!selectedCue || !focus.cuelistId) return;
    setBusy(true);
    try {
      await program(cueUpdateFromProgrammer, {
        cuelistId: focus.cuelistId,
        cueId: selectedCue.id,
        recordAs: 'reference',
      });
      setUpdating(false);
      toast.push({
        kind: 'success',
        message: t('programmer.updatedCue', {
          number: selectedCue.number,
          cuelist: focusedCuelist.data?.name ?? '',
        }),
      });
    } catch (error) {
      setUpdating(false);
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`${panel.root} ${styles.root}`} data-testid="live-view">
      <div className={panel.toolbar} role="toolbar" aria-label={t('live.title')}>
        <div className={styles.who}>
          <strong data-testid="live-owner">
            {t('live.programmerOf', { name: me.actor.displayName })}
          </strong>
          <span className={panel.muted}>{t('live.programmerHint')}</span>
        </div>
        <span className={panel.spacer} />
        <span className={panel.muted} aria-live="polite" data-testid="live-count">
          {t('live.valueCount', { count: held.values })}
          {held.effects > 0 ? ` · ${t('live.effectCount', { count: held.effects })}` : ''}
        </span>
        <label className={styles.fade}>
          <span>{t('programmer.fade')}</span>
          <select
            className={controls.select}
            aria-label={t('programmer.clearFade')}
            value={fade}
            onChange={(event) => setFade(Number(event.target.value))}
          >
            {FADE_CHOICES.map((seconds) => (
              <option key={seconds} value={seconds}>
                {seconds === 0 ? t('programmer.fadeNone') : `${seconds} s`}
              </option>
            ))}
          </select>
        </label>
        <Button
          size="touch"
          variant="danger"
          className={styles.clear}
          disabled={!canEdit || !hasProgrammed}
          title={t('live.clearHint')}
          onClick={clear}
        >
          {t('live.clear')}
        </Button>
        <Button
          size="touch"
          variant="primary"
          disabled={!canEdit || !hasProgrammed}
          title={t('live.recordHint')}
          onClick={() => setRecording(true)}
        >
          {t('live.record')}
        </Button>
        <Button
          size="touch"
          disabled={!canEdit || !selectedCue || !hasProgrammed}
          title={selectedCue ? t('programmer.updateCueHint') : t('programmer.updateCueNeedsFocus')}
          onClick={() => setUpdating(true)}
        >
          {selectedCue
            ? t('programmer.updateCueNumber', { number: selectedCue.number })
            : t('programmer.updateCue')}
        </Button>
      </div>
      {blind ? (
        <div className={styles.blind} role="status">
          {t('live.blind')}
        </div>
      ) : null}
      <CueContents
        look={look}
        effects={buffer?.effects ?? []}
        presets={presetById}
        label={t('live.table')}
        emptyText={t('live.empty')}
      />
      <RecordCueDialog open={recording} onClose={() => setRecording(false)} />
      <ConfirmDialog
        open={updating}
        onOpenChange={setUpdating}
        title={t('programmer.updateCueTitle', { number: selectedCue?.number ?? '' })}
        message={t('programmer.updateCueMessage', { cuelist: focusedCuelist.data?.name ?? '' })}
        confirmLabel={t('programmer.updateCue')}
        danger
        busy={busy}
        onConfirm={() => void updateCue()}
      />
    </div>
  );
}
