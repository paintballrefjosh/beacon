import { cueSetTiming } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useCueMarks } from '../api/limits.js';
import { useCuelist, useProgramRun } from '../api/program.js';
import { reviewOf } from '../api/review-model.js';
import { useCan } from '../api/session.js';
import { formatDateTime } from '../i18n/format.js';
import { formatSeconds, parseSeconds } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import { usePreviewCue } from '../lib/preview-cue.js';
import { useWatchChanges } from '../state/change-watch.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import panel from '../ui/panel.module.css';
import { CueEditorIcon } from '../ui/program-icons.js';
import { ClockIcon } from '../ui/m8-icons.js';
import { LimitMark } from '../ui/limit-mark.js';
import styles from './cue-editor.module.css';
import { CueValuesEditor } from './cue-values-editor.js';
import { definePanel } from './panel-definition.js';
import { AiBadge, ReviewButtons } from './review-ui.js';
import { TimecodeTriggerDialog } from './timecode-trigger-dialog.js';
import tcStyles from './timecode.module.css';

/**
 * The cue's one fade time (every parameter fades over it). Type a time and press Enter or leave
 * the field to save it; a wrong entry is put back and reported.
 */
function FadeField(props: {
  seconds: number;
  disabled: boolean;
  onSave: (seconds: number) => void;
  onInvalid: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(formatSeconds(props.seconds));
  useEffect(() => setText(formatSeconds(props.seconds)), [props.seconds]);
  const commit = () => {
    const seconds = parseSeconds(text);
    if (seconds === null) {
      setText(formatSeconds(props.seconds));
      props.onInvalid();
    } else if (seconds !== props.seconds) {
      props.onSave(seconds);
    }
  };
  return (
    <label className={styles.fade} title={t('cueSheet.help.fade')}>
      <span>{t('cueEditor.fade')}</span>
      <input
        className={`${controls.input} ${styles.fadeInput}`}
        value={text}
        inputMode="decimal"
        disabled={props.disabled}
        maxLength={8}
        aria-label={t('cueEditor.fadeLabel')}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          }
        }}
      />
      <span>{t('cueEditor.seconds')}</span>
    </label>
  );
}

/** Cue Editor: what the focused cue does to each fixture, and where each value comes from. */
function CueEditorPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const mayEdit = can('program.edit');
  const run = useProgramRun();
  const history = useProgramHistory();
  const focus = useCueFocus();
  const cuelist = useCuelist(focus.cuelistId);
  const marks = useCueMarks(cuelist.data);
  const [problem, setProblem] = useState<string | null>(null);
  const [showPrevious, setShowPrevious] = useState(false);
  const [editingTimecode, setEditingTimecode] = useState(false);
  const previewCue = usePreviewCue();
  useWatchChanges({ entity: 'cue', cuelistId: focus.cuelistId });
  useWatchChanges({ entity: 'cuelist', id: focus.cuelistId });

  useEffect(() => {
    if (cuelist.data) {
      cueFocus.retainCues(cuelist.data.id, new Set(cuelist.data.cues.map((c) => c.id)));
    }
  }, [cuelist.data]);

  const cue = cuelist.data?.cues.find((c) => c.id === focus.cueId) ?? null;
  // A cue an AI changed waits for review; "Show previous" swaps in how it was before (read only).
  const review = reviewOf(cue);
  const pending = review?.status === 'pending' ? review : null;
  const previous = pending?.previous ?? null;
  const showingPrevious = showPrevious && previous !== null;
  const canEdit = mayEdit && !showingPrevious;
  useEffect(() => {
    setShowPrevious(false);
  }, [focus.cueId]);
  const patch = async (action: () => Promise<unknown>): Promise<void> => {
    setProblem(null);
    try {
      await action();
    } catch (error) {
      setProblem(errorMessage(t, error));
    }
  };

  const heading = cue
    ? t('cueEditor.heading', {
        number: cue.number,
        name: cue.name || t('cueEditor.unnamed'),
        cuelist: cuelist.data?.name ?? '',
        mode: t(`cueSheet.mode.${cue.mode}`),
      })
    : t('cueEditor.noCue');

  return (
    <div className={`${panel.root} ${styles.root}`} onKeyDown={history.onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('cueEditor.toolbar')}>
        <h2 className={styles.heading}>{heading}</h2>
        {cue && marks.has(cue.id) ? (
          <LimitMark label={t('limits.mark.cue', { rules: marks.get(cue.id) })} />
        ) : null}
        {cue && cue.trigger.kind === 'timecode' ? (
          <button
            type="button"
            className={tcStyles.tcChip}
            disabled={!mayEdit}
            title={t('cueEditor.timecodeTitle')}
            aria-label={t('cueEditor.timecodeChip', { frame: cue.trigger.frame })}
            onClick={() => setEditingTimecode(true)}
          >
            <ClockIcon size={12} />
            {cue.trigger.frame}
          </button>
        ) : null}
        {cue ? (
          <FadeField
            seconds={cue.timing.fadeSec}
            disabled={!canEdit}
            onSave={(seconds) =>
              void patch(() => run(cueSetTiming, { cueId: cue.id, timing: { fadeSec: seconds } }))
            }
            onInvalid={() => setProblem(t('cueSheet.timeInvalid'))}
          />
        ) : null}
        <span className={panel.spacer} />
        {mayEdit && cue ? <HistoryButtons history={history} /> : null}
      </div>
      {cue && pending && focus.cuelistId ? (
        <div className={styles.review} role="region" aria-label={t('aiReview.bannerLabel')}>
          <AiBadge review={pending} />
          <p className={styles.reviewText}>
            {t(previous ? 'aiReview.bannerChanged' : 'aiReview.bannerNew', {
              name: pending.by.displayName,
              time: formatDateTime(pending.at),
            })}
            {showingPrevious ? ` ${t('aiReview.showingPrevious')}` : ''}
          </p>
          <div className={styles.reviewActions}>
            <Button onClick={() => previewCue(focus.cuelistId ?? '', cue.id)}>
              {t('aiReview.preview')}
            </Button>
            {previous ? (
              <Button aria-pressed={showingPrevious} onClick={() => setShowPrevious((on) => !on)}>
                {showingPrevious ? t('aiReview.showCurrent') : t('aiReview.showPrevious')}
              </Button>
            ) : null}
            <ReviewButtons
              cueNumber={cue.number}
              target={{
                cuelistId: focus.cuelistId,
                cueId: cue.id,
                cueNumber: cue.number,
                isNew: previous === null,
              }}
            />
          </div>
        </div>
      ) : null}
      <CueValuesEditor
        cuelistId={focus.cuelistId}
        cueId={focus.cueId}
        canEdit={canEdit}
        showingPrevious={showingPrevious}
        problem={problem}
        onProblem={setProblem}
      />
      {mayEdit && cue && cuelist.data ? (
        <TimecodeTriggerDialog
          target={
            editingTimecode
              ? {
                  cueId: cue.id,
                  cueNumber: cue.number,
                  frame: cue.trigger.kind === 'timecode' ? cue.trigger.frame : '',
                  cuelist: { id: cuelist.data.id, timecode: cuelist.data.timecode },
                }
              : null
          }
          onClose={() => setEditingTimecode(false)}
        />
      ) : null}
    </div>
  );
}

export const cueEditorPanel = definePanel({
  id: 'cueEditor',
  titleKey: 'cueEditor.panelTitle',
  descriptionKey: 'cueEditor.panelDescription',
  icon: CueEditorIcon,
  component: CueEditorPanel,
  permission: 'program.edit',
  singleton: true,
});
