import type { CuelistTimecode, TimecodeSourceStatus } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { useTimecodeSource } from '../api/timecode.js';
import { cuelistTime } from '../lib/timecode.js';
import { ClockIcon } from '../ui/m8-icons.js';
import styles from './timecode.module.css';

/** `--:--:--:--`: no position yet. */
const BLANK = '--:--:--:--';

type ReadoutState = 'running' | 'stopped' | 'waiting' | 'missing';

function stateOf(source: TimecodeSourceStatus | undefined): ReadoutState {
  if (!source) return 'missing';
  if (source.running) return 'running';
  return source.lastAt === null ? 'waiting' : 'stopped';
}

/** The position and state of a source as a big monospace readout; shared by panels. */
export function TimecodeClock(props: {
  label: string;
  source: TimecodeSourceStatus | undefined;
  /** The text to show (a cuelist's time), or null for the source's own position. */
  time?: string | null;
  size: 'compact' | 'large';
  /** Shown small under the readout, e.g. the source's own position when an offset applies. */
  hint?: string;
}) {
  const { t } = useTranslation();
  const state = stateOf(props.source);
  const shown = props.time ?? props.source?.timecode ?? BLANK;
  return (
    <div
      className={styles.readout}
      data-size={props.size}
      data-state={state}
      data-testid="timecode-readout"
    >
      <div className={styles.readoutHead}>
        <ClockIcon size={props.size === 'large' ? 18 : 14} />
        <span className={styles.readoutSource}>{props.label}</span>
        <span className={styles.status} data-state={state}>
          <span className={styles.dot} aria-hidden="true" />
          {t(`timecode.state.${state}`)}
        </span>
      </div>
      <span
        className={styles.value}
        role="timer"
        aria-label={t('timecode.readout.label', { name: props.label })}
        data-testid="timecode-value"
      >
        {shown}
      </span>
      {props.hint ? <span className={styles.readoutHint}>{props.hint}</span> : null}
    </div>
  );
}

/**
 * The timecode of a cuelist that follows one: the source name, whether it is running and the
 * position the cuelist compares its cues against (the source's position in the cuelist's rate
 * plus its offset), HH:MM:SS:FF. Renders nothing while the cuelist's timecode is off.
 */
export function TimecodeReadout(props: {
  settings: CuelistTimecode | undefined;
  size?: 'compact' | 'large';
}) {
  const { t } = useTranslation();
  const settings = props.settings;
  const enabled = settings?.enabled === true;
  const source = useTimecodeSource(enabled ? settings.source : null);
  if (!settings || !enabled) return null;
  const status = source.data;
  const time = status ? cuelistTime(status, settings) : null;
  const offset = (settings.offsetFrames ?? 0) !== 0;
  return (
    <TimecodeClock
      label={status?.name ?? settings.source}
      source={status}
      time={time?.label ?? null}
      size={props.size ?? 'compact'}
      {...(offset && status?.timecode
        ? { hint: t('timecode.readout.sourceAt', { time: status.timecode }) }
        : {})}
    />
  );
}
