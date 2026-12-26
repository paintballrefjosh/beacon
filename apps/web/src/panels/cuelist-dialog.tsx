import { cuelistCreate, cuelistUpdate } from '@beacon/core';
import type { BackFromFirstChoice } from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useProgramRun } from '../api/program.js';
import type { CuelistListItem } from '../api/program.js';
import { formatSeconds, parseSeconds } from '../lib/cue-format.js';
import { errorMessage } from '../lib/errors.js';
import { cueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import styles from './cuelist-tabs.module.css';

interface FormState {
  name: string;
  number: string;
  priority: string;
  intensityMerge: 'HTP' | 'LTP';
  unrecordedFixtures: 'release' | 'hold';
  releaseTime: string;
  wrap: boolean;
  autoPlay: boolean;
  macrosOnDirect: boolean;
  effectSync: 'cuelist' | 'tempo';
  backFromFirst: BackFromFirstChoice;
  master: string;
}

const NEW_FORM: FormState = {
  name: '',
  number: '',
  priority: '0',
  intensityMerge: 'HTP',
  unrecordedFixtures: 'release',
  releaseTime: '2',
  wrap: false,
  autoPlay: false,
  macrosOnDirect: false,
  effectSync: 'cuelist',
  backFromFirst: 'default',
  master: '100',
};

function formFor(cuelist: CuelistListItem | null): FormState {
  if (!cuelist) return NEW_FORM;
  return {
    name: cuelist.name,
    number: String(cuelist.number),
    priority: String(cuelist.priority),
    intensityMerge: cuelist.intensityMerge,
    unrecordedFixtures: cuelist.unrecordedFixtures,
    releaseTime: formatSeconds(cuelist.releaseTimeSec),
    wrap: cuelist.wrap,
    autoPlay: cuelist.autoPlay,
    macrosOnDirect: cuelist.macrosOnDirect,
    effectSync: cuelist.effectSync,
    backFromFirst: cuelist.backFromFirst,
    master: String(Math.round(cuelist.masterLevel * 1000) / 10),
  };
}

/** Create a cuelist or edit its properties (priority, merge, release, wrap, master). */
export function CuelistDialog(props: {
  state: { kind: 'create' } | { kind: 'edit'; cuelist: CuelistListItem } | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const { state } = props;
  const editing = state?.kind === 'edit' ? state.cuelist : null;
  const [form, setForm] = useState<FormState>(NEW_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state) {
      setForm(formFor(state.kind === 'edit' ? state.cuelist : null));
      setError(null);
    }
  }, [state]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const number = form.number.trim() === '' ? null : Number(form.number);
  const numberOk =
    number === null
      ? editing === null
      : Number.isInteger(number) && number >= 1 && number <= 999_999;
  const priority = Number(form.priority);
  const priorityOk =
    form.priority.trim() !== '' && Number.isInteger(priority) && Math.abs(priority) <= 1000;
  const release = parseSeconds(form.releaseTime);
  const master = Number(form.master);
  const masterOk =
    form.master.trim() !== '' && Number.isFinite(master) && master >= 0 && master <= 100;
  const valid = form.name.trim() !== '' && numberOk && priorityOk && release !== null && masterOk;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!state || !valid || release === null) return;
    setBusy(true);
    setError(null);
    try {
      const settings = {
        name: form.name.trim(),
        priority,
        intensityMerge: form.intensityMerge,
        unrecordedFixtures: form.unrecordedFixtures,
        releaseTimeSec: release,
        wrap: form.wrap,
        autoPlay: form.autoPlay,
        macrosOnDirect: form.macrosOnDirect,
        effectSync: form.effectSync,
        backFromFirst: form.backFromFirst,
        masterLevel: Math.round(master * 10) / 1000,
      };
      if (editing) {
        await run(cuelistUpdate, {
          cuelistId: editing.id,
          ...settings,
          ...(number !== null && number !== editing.number ? { number } : {}),
        });
      } else {
        const created = await run(cuelistCreate, {
          ...settings,
          ...(number !== null ? { number } : {}),
        });
        cueFocus.focusCuelist(created.id);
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
      open={state !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={editing ? t('cuelists.editTitle', { name: editing.name }) : t('cuelists.createTitle')}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <Field
          label={t('cuelists.field.name')}
          error={form.name.trim() === '' ? t('cuelists.nameRequired') : undefined}
        >
          <input
            className={controls.input}
            value={form.name}
            maxLength={200}
            autoFocus
            onChange={(event) => set('name', event.target.value)}
          />
        </Field>
        <div className={styles.formGrid}>
          <Field
            label={t('cuelists.field.number')}
            hint={editing ? undefined : t('cuelists.numberHint')}
            error={numberOk ? undefined : t('cuelists.numberInvalid')}
          >
            <input
              className={controls.input}
              value={form.number}
              inputMode="numeric"
              onChange={(event) => set('number', event.target.value)}
            />
          </Field>
          <Field
            label={t('cuelists.field.priority')}
            hint={t('cuelists.priorityHint')}
            error={priorityOk ? undefined : t('cuelists.priorityInvalid')}
          >
            <input
              className={controls.input}
              value={form.priority}
              inputMode="numeric"
              onChange={(event) => set('priority', event.target.value)}
            />
          </Field>
          <Field label={t('cuelists.field.merge')} hint={t('cuelists.mergeHint')}>
            <select
              className={controls.select}
              value={form.intensityMerge}
              onChange={(event) => set('intensityMerge', event.target.value as 'HTP' | 'LTP')}
            >
              <option value="HTP">{t('cuelists.merge.HTP')}</option>
              <option value="LTP">{t('cuelists.merge.LTP')}</option>
            </select>
          </Field>
          <Field label={t('cuelists.field.unrecorded')} hint={t('cuelists.unrecordedHint')}>
            <select
              className={controls.select}
              value={form.unrecordedFixtures}
              onChange={(event) =>
                set('unrecordedFixtures', event.target.value as 'release' | 'hold')
              }
            >
              <option value="release">{t('cuelists.unrecorded.release')}</option>
              <option value="hold">{t('cuelists.unrecorded.hold')}</option>
            </select>
          </Field>
          <Field
            label={t('cuelists.field.releaseTime')}
            error={release === null ? t('cueSheet.timeInvalid') : undefined}
          >
            <input
              className={controls.input}
              value={form.releaseTime}
              inputMode="decimal"
              onChange={(event) => set('releaseTime', event.target.value)}
            />
          </Field>
          <Field
            label={t('cuelists.field.master')}
            error={masterOk ? undefined : t('cuelists.masterInvalid')}
          >
            <input
              className={controls.input}
              value={form.master}
              inputMode="decimal"
              onChange={(event) => set('master', event.target.value)}
            />
          </Field>
        </div>
        <Field label={t('cuelists.field.backFromFirst')} hint={t('cuelists.backFromFirstHint')}>
          <select
            className={controls.select}
            value={form.backFromFirst}
            onChange={(event) => set('backFromFirst', event.target.value as BackFromFirstChoice)}
          >
            <option value="default">{t('backFromFirst.default')}</option>
            <option value="stay">{t('backFromFirst.stay')}</option>
            <option value="release">{t('backFromFirst.release')}</option>
            <option value="last">{t('backFromFirst.last')}</option>
          </select>
        </Field>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={form.wrap}
            onChange={(event) => set('wrap', event.target.checked)}
          />
          {t('cuelists.field.wrap')}
        </label>
        <div>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={form.autoPlay}
              onChange={(event) => set('autoPlay', event.target.checked)}
            />
            {t('cuelists.field.autoPlay')}
          </label>
          <div className={controls.hint}>{t('cuelists.autoPlayHint')}</div>
        </div>
        <div>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={form.macrosOnDirect}
              onChange={(event) => set('macrosOnDirect', event.target.checked)}
            />
            {t('cuelists.field.macrosOnDirect')}
          </label>
          <div className={controls.hint}>{t('cuelists.macrosOnDirectHint')}</div>
        </div>
        <Field label={t('cuelists.field.effectSync')} hint={t('cuelists.effectSyncHint')}>
          <select
            className={controls.select}
            value={form.effectSync}
            onChange={(event) => set('effectSync', event.target.value as FormState['effectSync'])}
          >
            <option value="cuelist">{t('cuelists.effectSyncOption.cuelist')}</option>
            <option value="tempo">{t('cuelists.effectSyncOption.tempo')}</option>
          </select>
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
            {editing ? t('common.save') : t('cuelists.createButton')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
