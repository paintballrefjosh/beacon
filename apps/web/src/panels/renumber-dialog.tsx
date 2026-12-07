import { cueRenumber } from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelist, useProgramRun } from '../api/program.js';
import { parseCueNumber } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';

/**
 * Renumber a cuelist's cues in order from a start number with a step (`cue.renumber`). Opened from
 * the cuelist tab's menu (Renumber cues…).
 */
export function RenumberDialog(props: {
  /** The cuelist to renumber; `null` = closed. */
  cuelistId: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const cuelist = useCuelist(props.cuelistId);
  const count = cuelist.data?.cues.length ?? 0;
  const open = props.cuelistId !== null;
  const [start, setStart] = useState('1');
  const [step, setStep] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setStart('1');
      setStep('1');
      setError(null);
    }
  }, [open]);

  const startNumber = parseCueNumber(start);
  const stepNumber = parseCueNumber(step);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!props.cuelistId || startNumber === null || stepNumber === null) return;
    setBusy(true);
    setError(null);
    try {
      await run(cueRenumber, {
        cuelistId: props.cuelistId,
        start: startNumber,
        step: stepNumber,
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
      open={open}
      onOpenChange={(next) => !next && props.onClose()}
      title={t('cueSheet.renumberTitle')}
      description={t('cueSheet.renumberMessage', { count })}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <Field
          label={t('cueSheet.renumberStart')}
          error={startNumber === null ? t('cueSheet.numberInvalid') : undefined}
        >
          <input
            className={controls.input}
            value={start}
            inputMode="decimal"
            autoFocus
            onChange={(event) => setStart(event.target.value)}
          />
        </Field>
        <Field
          label={t('cueSheet.renumberStep')}
          error={stepNumber === null ? t('cueSheet.numberInvalid') : undefined}
        >
          <input
            className={controls.input}
            value={step}
            inputMode="decimal"
            onChange={(event) => setStep(event.target.value)}
          />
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
          <Button
            size="touch"
            variant="primary"
            type="submit"
            disabled={busy || count === 0 || startNumber === null || stepNumber === null}
          >
            {t('cueSheet.renumber')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
