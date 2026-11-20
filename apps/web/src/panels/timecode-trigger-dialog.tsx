import { cueSetTiming } from '@beacon/core';
import type { CuelistTimecode } from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useProgramRun } from '../api/program.js';
import { useTimecodeSource } from '../api/timecode.js';
import { errorMessage } from '../lib/errors.js';
import { cuelistTime, rateLabel, timecodeProblem } from '../lib/timecode.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import { TimecodeInput } from './timecode-input.js';
import styles from './timecode.module.css';

export interface TimecodeTriggerTarget {
  cueId: string;
  cueNumber: string;
  /** The frame already set (editing), `''` for a new timecode trigger. */
  frame: string;
  cuelist: { id: string; timecode?: CuelistTimecode | undefined };
}

/**
 * Set a cue's Timecode trigger: the time (HH:MM:SS:FF, `;` before the frames for drop-frame) at
 * which the cuelist's timecode source fires the cue. Validated for the cuelist's frame rate, and
 * "Use current timecode" captures the position the source is at right now.
 */
export function TimecodeTriggerDialog(props: {
  target: TimecodeTriggerTarget | null;
  onClose: () => void;
}) {
  const { target, onClose } = props;
  const { t } = useTranslation();
  const run = useProgramRun();
  const settings = target?.cuelist.timecode;
  const source = useTimecodeSource(settings?.source ?? null, target !== null);
  const [frame, setFrame] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (target) {
      setFrame(target.frame);
      setError(null);
    }
  }, [target]);

  // The cue's frame is written in the cuelist's rate; with none set, any rate's syntax passes.
  const rate = settings?.rate ?? source.data?.rate ?? undefined;
  const checkRate = settings?.rate;
  const problem = frame === '' ? null : timecodeProblem(frame, checkRate);
  const valid = frame !== '' && problem === null;
  const now = source.data && settings ? cuelistTime(source.data, settings) : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!target || !valid) return;
    setBusy(true);
    setError(null);
    try {
      await run(cueSetTiming, { cueId: target.cueId, trigger: { kind: 'timecode', frame } });
      onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('timecode.trigger.title', { number: target?.cueNumber ?? '' })}
      description={t('timecode.trigger.intro')}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <div className={styles.inputRow}>
          <Field
            label={t('timecode.trigger.frame')}
            hint={
              checkRate !== undefined
                ? t('timecode.trigger.rateHint', { rate: rateLabel(checkRate) })
                : t('timecode.trigger.anyRateHint')
            }
            error={problem ? t(`timecode.error.${problem.key}`, problem.params) : undefined}
          >
            <TimecodeInput
              value={frame}
              onValueChange={setFrame}
              rate={rate}
              autoFocus
              aria-label={t('timecode.trigger.frame')}
            />
          </Field>
          <Button
            disabled={!now}
            title={now ? undefined : t('timecode.trigger.noPosition')}
            onClick={() => now && setFrame(now.label)}
          >
            {t('timecode.trigger.useCurrent')}
          </Button>
        </div>
        {now ? (
          <p className={styles.note}>{t('timecode.trigger.current', { time: now.label })}</p>
        ) : null}
        {!settings?.enabled ? (
          <p className={styles.warning} role="status">
            {settings ? t('timecode.trigger.disabled') : t('timecode.trigger.notSetUp')}
          </p>
        ) : null}
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button size="touch" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy || !valid}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
