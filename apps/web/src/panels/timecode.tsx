import { INTERNAL_TIMECODE_SOURCE } from '@beacon/core';
import type { TimecodeRate, TimecodeSourceStatus } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../api/session.js';
import { useInternalTimecode, useTimecodeSources } from '../api/timecode.js';
import { formatDateTime } from '../i18n/format.js';
import { RATES, rateLabel, timecodeProblem } from '../lib/timecode.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Field } from '../ui/field.js';
import { ClockIcon } from '../ui/m8-icons.js';
import { PlayIcon, StopIcon } from '../ui/program-icons.js';
import panel from '../ui/panel.module.css';
import { definePanel } from './panel-definition.js';
import { TimecodeClock } from './timecode-readout.js';
import { TimecodeInput } from './timecode-input.js';
import styles from './timecode.module.css';

/** The internal generator's transport: start (optionally from a position), stop, go to, reset. */
function InternalTransport(props: { source: TimecodeSourceStatus; disabled: boolean }) {
  const { t } = useTranslation();
  const { source } = props;
  const generator = useInternalTimecode();
  const [rate, setRate] = useState<TimecodeRate>(source.rate ?? 30);
  const [position, setPosition] = useState('');
  const [busy, setBusy] = useState(false);

  // The generator's own rate wins once it has one (after a start).
  useEffect(() => {
    if (source.rate !== null) setRate(source.rate);
  }, [source.rate]);

  const activeRate = source.rate ?? rate;
  const problem = position === '' ? null : timecodeProblem(position, activeRate);
  const positionOk = position !== '' && problem === null;
  const zero = activeRate === 29.97 ? '00:00:00;00' : '00:00:00:00';

  const guarded = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };
  const off = props.disabled || busy;

  return (
    <div className={styles.transport} role="group" aria-label={t('timecode.internal.transport')}>
      <Field
        label={t('timecode.internal.position')}
        className={styles.transportField}
        error={problem ? t(`timecode.error.${problem.key}`, problem.params) : undefined}
      >
        <TimecodeInput
          value={position}
          onValueChange={setPosition}
          rate={activeRate}
          disabled={props.disabled}
        />
      </Field>
      <Field label={t('timecode.internal.rate')} className={styles.transportRate}>
        <select
          className={controls.select}
          value={String(rate)}
          disabled={props.disabled || source.running}
          onChange={(event) => setRate(Number(event.target.value) as TimecodeRate)}
        >
          {RATES.map((r) => (
            <option key={r} value={String(r)}>
              {rateLabel(r)}
            </option>
          ))}
        </select>
      </Field>
      <Button
        size="touch"
        variant="primary"
        disabled={off || source.running || (position !== '' && !positionOk)}
        onClick={() =>
          void guarded(() => generator.start({ rate, ...(positionOk ? { frame: position } : {}) }))
        }
      >
        <PlayIcon size={16} />
        {t('timecode.internal.start')}
      </Button>
      <Button
        size="touch"
        disabled={off || !source.running}
        onClick={() => void guarded(() => generator.stop())}
      >
        <StopIcon size={14} />
        {t('timecode.internal.stop')}
      </Button>
      <Button
        size="touch"
        disabled={off || !positionOk || source.rate === null}
        title={t('timecode.internal.locateHint')}
        onClick={() => void guarded(() => generator.locate(position))}
      >
        {t('timecode.internal.locate')}
      </Button>
      <Button
        size="touch"
        disabled={off || source.rate === null}
        onClick={() => void guarded(() => generator.locate(zero))}
      >
        {t('timecode.internal.reset')}
      </Button>
    </div>
  );
}

/**
 * Timecode: every timecode source (the built-in generator and the MIDI devices that send MTC)
 * with its running state and position, and the generator's transport for rehearsal, testing and
 * shows without a timecode device. Cuelists follow a source through their Timecode settings
 * (Cuelists panel) and fire the cues that have a Timecode trigger.
 */
function TimecodePanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canRun = can('playback.run');
  const sources = useTimecodeSources();
  const list = sources.data;
  const hasMtc = (list ?? []).some((s) => s.kind === 'mtc');

  let body;
  if (sources.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (!list) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else {
    body = (
      <ul className={styles.sources} aria-label={t('timecode.panel.sourcesLabel')}>
        {list.map((source) => (
          <li key={source.id} className={styles.source} data-source={source.id}>
            <TimecodeClock label={source.name} source={source} size="large" />
            <div className={styles.sourceMeta}>
              <span>
                {source.kind === 'internal' ? t('timecode.kind.internal') : t('timecode.kind.mtc')}
              </span>
              {source.rate !== null ? (
                <span>{t('timecode.panel.rate', { rate: rateLabel(source.rate) })}</span>
              ) : null}
              {source.direction === 'backward' ? <span>{t('timecode.panel.backward')}</span> : null}
              {source.lastAt ? (
                <span>
                  {t('timecode.panel.lastInput', { time: formatDateTime(source.lastAt) })}
                </span>
              ) : null}
            </div>
            {source.id === INTERNAL_TIMECODE_SOURCE && source.kind === 'internal' ? (
              canRun ? (
                <InternalTransport source={source} disabled={false} />
              ) : (
                <p className={styles.note}>{t('timecode.panel.noPermission')}</p>
              )
            ) : null}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <div className={panel.root}>
      <p className={styles.note}>{t('timecode.panel.intro')}</p>
      {body}
      {list && !hasMtc ? <p className={styles.note}>{t('timecode.panel.noMtc')}</p> : null}
    </div>
  );
}

export const timecodePanel = definePanel({
  id: 'timecode',
  titleKey: 'timecode.panel.title',
  descriptionKey: 'timecode.panel.description',
  icon: ClockIcon,
  component: TimecodePanel,
  permission: 'show.view',
  singleton: true,
});
