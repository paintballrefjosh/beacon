import { INTERNAL_TIMECODE_SOURCE, cuelistUpdate } from '@beacon/core';
import type { CuelistTimecode, TimecodeFollowMode, TimecodeRate } from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useProgramRun } from '../api/program.js';
import { useTimecodeSources } from '../api/timecode.js';
import { errorMessage } from '../lib/errors.js';
import { RATES, cuelistTime, formatOffset, parseOffset, rateLabel } from '../lib/timecode.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import styles from './timecode.module.css';

interface Draft {
  enabled: boolean;
  source: string;
  /** `''` = the source's own rate. */
  rate: '' | `${TimecodeRate}`;
  offset: string;
  followMode: TimecodeFollowMode;
}

const NEW_DRAFT: Draft = {
  enabled: true,
  source: INTERNAL_TIMECODE_SOURCE,
  rate: '',
  offset: '',
  followMode: 'chase',
};

function draftOf(settings: CuelistTimecode | undefined): Draft {
  if (!settings) return NEW_DRAFT;
  return {
    enabled: settings.enabled,
    source: settings.source,
    rate: settings.rate === undefined ? '' : (String(settings.rate) as `${TimecodeRate}`),
    offset:
      settings.offsetFrames === undefined || settings.offsetFrames === 0
        ? ''
        : formatOffset(settings.offsetFrames, settings.rate ?? 30),
    followMode: settings.followMode,
  };
}

/**
 * Timecode settings of one cuelist: follow a timecode source (the internal generator or a MIDI
 * device sending MTC) and fire the cues that have a Timecode trigger. Saved with
 * `cuelist.update { timecode }`; "Remove" sends `null`.
 */
export function CuelistTimecodeDialog(props: {
  cuelist: { id: string; name: string; timecode?: CuelistTimecode | undefined } | null;
  onClose: () => void;
}) {
  const { cuelist, onClose } = props;
  const { t } = useTranslation();
  const run = useProgramRun();
  const sources = useTimecodeSources(cuelist !== null);
  const [draft, setDraft] = useState<Draft>(NEW_DRAFT);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (cuelist) {
      setDraft(draftOf(cuelist.timecode));
      setError(null);
    }
  }, [cuelist]);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const list = sources.data ?? [];
  const selected = list.find((s) => s.id === draft.source);
  const rate: TimecodeRate | undefined =
    draft.rate === '' ? undefined : (Number(draft.rate) as TimecodeRate);
  // Offsets typed as a timecode are in the cuelist's rate (else the source's, else 30).
  const offsetRate: TimecodeRate = rate ?? selected?.rate ?? 30;
  const offset = parseOffset(draft.offset, offsetRate);
  const valid = draft.source !== '' && offset !== null;
  const live = selected ? cuelistTime(selected, { rate, offsetFrames: offset ?? 0 }) : null;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!cuelist || !valid || offset === null) return;
    setBusy(true);
    setError(null);
    try {
      await run(cuelistUpdate, {
        cuelistId: cuelist.id,
        timecode: {
          enabled: draft.enabled,
          source: draft.source,
          followMode: draft.followMode,
          ...(rate !== undefined ? { rate } : {}),
          ...(offset !== 0 ? { offsetFrames: offset } : {}),
        },
      });
      onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!cuelist) return;
    setBusy(true);
    setError(null);
    try {
      await run(cuelistUpdate, { cuelistId: cuelist.id, timecode: null });
      onClose();
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={cuelist !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('timecode.cuelist.title', { name: cuelist?.name ?? '' })}
      description={t('timecode.cuelist.intro')}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => set('enabled', event.target.checked)}
          />
          {t('timecode.cuelist.enable')}
        </label>

        <Field label={t('timecode.cuelist.source')} hint={t('timecode.cuelist.sourceHint')}>
          <select
            className={controls.select}
            value={draft.source}
            onChange={(event) => set('source', event.target.value)}
          >
            {list.map((source) => (
              <option key={source.id} value={source.id}>
                {source.name}
                {source.running ? ` · ${t('timecode.state.running')}` : ''}
              </option>
            ))}
            {!selected && draft.source !== '' ? (
              <option value={draft.source}>
                {t('timecode.cuelist.unknownSource', { id: draft.source })}
              </option>
            ) : null}
          </select>
        </Field>

        <div className={styles.grid2}>
          <Field label={t('timecode.cuelist.rate')} hint={t('timecode.cuelist.rateHint')}>
            <select
              className={controls.select}
              value={draft.rate}
              onChange={(event) => set('rate', event.target.value as Draft['rate'])}
            >
              <option value="">{t('timecode.cuelist.rateSource')}</option>
              {RATES.map((r) => (
                <option key={r} value={String(r)}>
                  {rateLabel(r)}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label={t('timecode.cuelist.offset')}
            hint={t('timecode.cuelist.offsetHint')}
            error={offset === null ? t('timecode.cuelist.offsetInvalid') : undefined}
          >
            <input
              className={`${controls.input} ${styles.mono}`}
              value={draft.offset}
              placeholder="0"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => set('offset', event.target.value)}
            />
          </Field>
        </div>

        <div className={styles.preview} aria-live="off" data-testid="timecode-offset-preview">
          <span className={styles.note}>{t('timecode.cuelist.preview')}</span>
          <span className={styles.mono}>
            {live ? live.label : t('timecode.cuelist.noPosition')}
          </span>
        </div>

        <fieldset className={styles.modes}>
          <legend>{t('timecode.cuelist.follow')}</legend>
          <label className={styles.modeChoice}>
            <input
              type="radio"
              name="timecode-follow"
              checked={draft.followMode === 'chase'}
              onChange={() => set('followMode', 'chase')}
            />
            <span>
              <strong>{t('timecode.cuelist.chase')}</strong>
              <span className={styles.note}>{t('timecode.cuelist.chaseHint')}</span>
            </span>
          </label>
          <label className={styles.modeChoice}>
            <input
              type="radio"
              name="timecode-follow"
              checked={draft.followMode === 'trigger'}
              onChange={() => set('followMode', 'trigger')}
            />
            <span>
              <strong>{t('timecode.cuelist.trigger')}</strong>
              <span className={styles.note}>{t('timecode.cuelist.triggerHint')}</span>
            </span>
          </label>
        </fieldset>

        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          {cuelist?.timecode ? (
            <Button size="touch" variant="danger" disabled={busy} onClick={() => void remove()}>
              {t('timecode.cuelist.remove')}
            </Button>
          ) : null}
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
