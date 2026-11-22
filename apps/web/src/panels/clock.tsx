import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useServerClock } from '../api/server-clock.js';
import {
  HOUR_FORMATS,
  formatClockDate,
  formatClockTime,
  isHourFormat,
  msToNextSecond,
} from '../lib/clock.js';
import type { HourFormat } from '../lib/clock.js';
import { ClockIcon } from '../ui/m8-icons.js';
import { definePanel } from './panel-definition.js';
import type { PanelProps } from './panel-definition.js';
import styles from './clock.module.css';

/**
 * The reading of `now()` that changes exactly on each second: the next tick is timed from the
 * clock itself (not a fixed 1000 ms interval), so it never drifts, and it re-reads when a hidden
 * tab (whose timers are throttled) comes back.
 */
export function useSecondTick(now: () => number): number {
  const [reading, setReading] = useState(now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const current = now();
      setReading(current);
      timer = setTimeout(tick, msToNextSecond(current));
    };
    const wake = () => {
      clearTimeout(timer);
      tick();
    };
    tick();
    document.addEventListener('visibilitychange', wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [now]);
  return reading;
}

interface ClockParams {
  hours: HourFormat;
  showDate: boolean;
}

/** The panel's own parameters, saved with the workspace layout. */
function readParams(props: PanelProps): ClockParams {
  const params = props.params as Record<string, unknown> | undefined;
  return {
    hours: isHourFormat(params?.['hours']) ? params['hours'] : 'locale',
    showDate: typeof params?.['showDate'] === 'boolean' ? params['showDate'] : true,
  };
}

/**
 * Clock: the time in hours, minutes and seconds, big enough to read across the room. It scales
 * with the panel (container query units), follows the language's 12 or 24 hour habit unless a
 * format is chosen, and shows the date small underneath. It uses the Beacon server's clock when
 * the server answers, else this device's, and says which.
 */
function ClockPanel(props: PanelProps) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<ClockParams>(() => readParams(props));
  const { now, source } = useServerClock();
  const reading = useSecondTick(now);

  const change = (patch: Partial<ClockParams>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    try {
      props.api?.updateParameters({ ...next });
    } catch {
      // Not inside a workspace: the choice lasts until the panel closes.
    }
  };

  const time = formatClockTime(reading, settings.hours);
  // The type size is worked out from the number of characters so the whole time always fits.
  const face = { '--chars': time.length } as CSSProperties;

  return (
    <div className={styles.root} data-testid="clock-panel">
      <div className={styles.face} style={face} data-testid="clock-face">
        <time
          className={styles.time}
          dateTime={new Date(reading).toISOString()}
          data-testid="clock-time"
          data-source={source}
        >
          {time}
        </time>
        {settings.showDate ? (
          <span className={styles.date} data-testid="clock-date">
            {formatClockDate(reading)}
          </span>
        ) : null}
      </div>
      <div className={styles.controls}>
        <div className={styles.choice} role="group" aria-label={t('clock.hours.label')}>
          {HOUR_FORMATS.map((format) => (
            <button
              key={format}
              type="button"
              className={styles.option}
              aria-pressed={settings.hours === format}
              title={t(`clock.hours.${format}Title`)}
              onClick={() => change({ hours: format })}
            >
              {t(`clock.hours.${format}`)}
            </button>
          ))}
        </div>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={settings.showDate}
            onChange={(event) => change({ showDate: event.target.checked })}
          />
          {t('clock.showDate')}
        </label>
        <span className={styles.source} data-testid="clock-source" data-source={source}>
          {t(`clock.source.${source}`)}
        </span>
      </div>
    </div>
  );
}

export const clockPanel = definePanel({
  id: 'clock',
  titleKey: 'clock.title',
  descriptionKey: 'clock.description',
  icon: ClockIcon,
  component: ClockPanel,
  // A clock is for everyone in the room, whatever their role.
  permission: null,
});
