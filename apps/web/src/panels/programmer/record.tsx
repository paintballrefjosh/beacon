import { cueNumberSchema, cueNumberToHundredths, cueRecord } from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelist, useCuelists, useProgramRun } from '../../api/program.js';
import { errorMessage } from '../../lib/errors.js';
import { cueFocus } from '../../state/cue-focus.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { Modal } from '../../ui/dialog.js';
import dialogStyles from '../../ui/dialog.module.css';
import { Field } from '../../ui/field.js';
import { BRIEF_TOAST_MS, useToast } from '../../ui/toast.js';

type CueRecordMode = 'merge' | 'replace' | 'insert';

export interface RecordCueDialogProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Record the programmer into a cue (`cue.record`): target cuelist (the focused one by
 * default), an automatic or typed number, merge / replace / insert, blocked or tracking.
 * Writing over an existing cue asks for confirmation first.
 */
export function RecordCueDialog({ open, onClose }: RecordCueDialogProps) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const toast = useToast();
  const cuelists = useCuelists();
  const [cuelistId, setCuelistId] = useState('');
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [mode, setMode] = useState<CueRecordMode>('merge');
  const [cueType, setCueType] = useState<'blocked' | 'tracking'>('blocked');
  const [recordAs, setRecordAs] = useState<'reference' | 'values'>('reference');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setNumber('');
    setName('');
    setMode('merge');
    setCueType('blocked');
    setRecordAs('reference');
    setConfirming(false);
    setError(null);
    setCuelistId(cueFocus.get().cuelistId ?? '');
  }, [open]);

  const lists = cuelists.data;
  const targetId =
    lists?.find((l) => l.id === cuelistId)?.id ?? (cuelistId === '' ? (lists?.[0]?.id ?? '') : '');
  const target = lists?.find((l) => l.id === targetId);
  const cuelist = useCuelist(targetId === '' ? null : targetId);
  const trimmed = number.trim();
  const numberOk = trimmed === '' || cueNumberSchema.safeParse(trimmed).success;
  const existing =
    trimmed !== '' && numberOk
      ? cuelist.data?.cues.find(
          (cue) => cueNumberToHundredths(cue.number) === cueNumberToHundredths(trimmed),
        )
      : undefined;
  const overwrites = existing !== undefined && mode !== 'insert';

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!target || !numberOk || busy) return;
    if (overwrites && !confirming) {
      setConfirming(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await run(cueRecord, {
        cuelistId: target.id,
        ...(trimmed !== '' ? { cueNumber: trimmed } : {}),
        mode,
        recordMode: cueType,
        recordAs,
        ...(name.trim() !== '' ? { name: name.trim() } : {}),
      });
      cueFocus.focusCue(target.id, result.cue.id);
      toast.push({
        kind: 'success',
        durationMs: BRIEF_TOAST_MS,
        message: t(result.created ? 'programmer.recordedCue' : 'programmer.updatedCue', {
          number: result.cue.number,
          cuelist: target.name,
        }),
      });
      onClose();
    } catch (e) {
      setConfirming(false);
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t('programmer.recordCueTitle')}
      description={t('programmer.recordCueDescription')}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        {confirming && existing ? (
          <div className={controls.errorBanner} role="alert">
            {t(mode === 'replace' ? 'programmer.confirmReplace' : 'programmer.confirmMerge', {
              number: existing.number,
              cuelist: target?.name ?? '',
            })}
          </div>
        ) : (
          <>
            <Field label={t('programmer.recordCuelist')}>
              <select
                className={controls.select}
                value={targetId}
                onChange={(event) => setCuelistId(event.target.value)}
              >
                {(lists ?? []).map((list) => (
                  <option key={list.id} value={list.id}>
                    {list.number} {list.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field
              label={t('programmer.recordCueNumber')}
              hint={t('programmer.recordCueNumberHint')}
              error={numberOk ? undefined : t('programmer.cueNumberInvalid')}
            >
              <input
                className={controls.input}
                value={number}
                inputMode="decimal"
                placeholder={t('programmer.auto')}
                onChange={(event) => setNumber(event.target.value)}
              />
            </Field>
            <Field label={t('programmer.recordCueName')}>
              <input
                className={controls.input}
                value={name}
                maxLength={200}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={t('programmer.recordMode')} hint={t(`programmer.recordModeHint.${mode}`)}>
              <select
                className={controls.select}
                value={mode}
                onChange={(event) => setMode(event.target.value as CueRecordMode)}
              >
                <option value="merge">{t('programmer.mode.merge')}</option>
                <option value="replace">{t('programmer.mode.replace')}</option>
                <option value="insert">{t('programmer.mode.insert')}</option>
              </select>
            </Field>
            <Field label={t('programmer.cueType')} hint={t(`programmer.cueTypeHint.${cueType}`)}>
              <select
                className={controls.select}
                value={cueType}
                onChange={(event) => setCueType(event.target.value as 'blocked' | 'tracking')}
              >
                <option value="blocked">{t('programmer.cueTypeBlocked')}</option>
                <option value="tracking">{t('programmer.cueTypeTracking')}</option>
              </select>
            </Field>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={recordAs === 'values'}
                onChange={(event) => setRecordAs(event.target.checked ? 'values' : 'reference')}
              />
              {t('programmer.recordAsValues')}
            </label>
          </>
        )}
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button size="touch" onClick={() => (confirming ? setConfirming(false) : onClose())}>
            {confirming ? t('common.back') : t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant={confirming ? 'danger' : 'primary'}
            type="submit"
            disabled={busy || !target || !numberOk}
          >
            {confirming
              ? t(mode === 'replace' ? 'programmer.replaceCue' : 'programmer.mergeCue', {
                  number: existing?.number ?? '',
                })
              : t('programmer.recordCue')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export { RecordPresetDialog } from '../preset-record-dialog.js';
export type { RecordPresetDialogProps } from '../preset-record-dialog.js';
