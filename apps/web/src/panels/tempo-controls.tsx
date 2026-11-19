import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../api/session.js';
import { BEAT_FLASH_FRACTION, beatFlashLevel, parseBpm, useTempo } from '../api/tempo.js';
import type { TempoClock } from '../api/tempo.js';
import { browserFrameClock } from '../lib/frame-clock.js';
import type { FrameClock } from '../lib/frame-clock.js';
import { useOptimisticValue } from '../lib/use-live-value.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import styles from './tempo-controls.module.css';

/**
 * A dot that flashes on every beat of the global tempo. It runs on animation frames from the
 * tempo clock (the server's beat pinned by `beatPhase`, interpolated locally), writes the flash
 * level straight to the element (`--beat`, `data-on`, `data-beat-level`) and never re-renders.
 */
export function BeatIndicator(props: { clock: TempoClock; frame?: FrameClock; size?: number }) {
  const { clock, frame = browserFrameClock, size = 18 } = props;
  const node = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let handle: number | null = null;
    let last = '';
    const paint = (now: number) => {
      const level = clock.ready ? beatFlashLevel(clock.phase(now)) : 0;
      const text = level.toFixed(2);
      if (text !== last && node.current) {
        last = text;
        node.current.style.setProperty('--beat', text);
        node.current.dataset['beatLevel'] = text;
        node.current.dataset['on'] = level >= 0.5 ? 'true' : 'false';
      }
    };
    const loop = (now: number) => {
      paint(now);
      handle = frame.request(loop);
    };
    paint(frame.now());
    handle = frame.request(loop);
    return () => {
      if (handle !== null) frame.cancel(handle);
    };
  }, [clock, frame]);
  return (
    <span
      ref={node}
      className={styles.beat}
      style={{ width: size, height: size }}
      data-testid="beat-indicator"
      data-on="false"
      data-flash-fraction={BEAT_FLASH_FRACTION}
      aria-hidden="true"
    />
  );
}

export interface TempoControlsProps {
  /** `card`: big readout and TAP button (the Service panel). `bar`: compact (Playback). */
  variant: 'bar' | 'card';
  /** Frame source of the beat indicator (tests). */
  frame?: FrameClock;
}

/**
 * The global tempo (SPEC §6): the BPM with a beat flash, a big TAP button (`tempo.tap`) and a
 * BPM entry (`tempo.set`). Anyone who may run playback can use it; the others see the tempo.
 */
export function TempoControls({ variant, frame }: TempoControlsProps) {
  const { t } = useTranslation();
  const can = useCan();
  const canRun = can('playback.run');
  const tempo = useTempo();
  const [shown, setShown] = useOptimisticValue<number | null>(tempo.bpm);
  const [text, setText] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const bpm = parseBpm(text ?? '');
    if (bpm === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setText(null);
    setShown(bpm);
    tempo.set(bpm);
  };

  const readout = shown === null ? '—' : String(Math.round(shown * 10) / 10);
  return (
    <section
      className={`${styles.root} ${variant === 'card' ? styles.card : styles.bar}`}
      aria-label={t('tempo.label')}
      data-testid="tempo-controls"
    >
      <div className={styles.readout}>
        <BeatIndicator
          clock={tempo.clock}
          {...(frame ? { frame } : {})}
          size={variant === 'card' ? 28 : 18}
        />
        <output
          className={styles.bpm}
          aria-label={t('tempo.current', { bpm: readout })}
          data-testid="tempo-bpm"
        >
          {readout}
        </output>
        <span className={styles.unit}>{t('tempo.unit')}</span>
      </div>
      <Button
        size="touch"
        variant="primary"
        className={styles.tap}
        disabled={!canRun}
        title={t('tempo.tapHint')}
        onClick={() => tempo.tap()}
      >
        {t('tempo.tap')}
      </Button>
      <form className={styles.entry} onSubmit={submit}>
        <input
          className={controls.input}
          inputMode="decimal"
          aria-label={t('tempo.entry')}
          aria-invalid={invalid ? true : undefined}
          placeholder={t('tempo.entryPlaceholder')}
          disabled={!canRun}
          value={text ?? ''}
          onChange={(event) => {
            setText(event.target.value);
            setInvalid(false);
          }}
          onBlur={() => {
            if (text === '') setText(null);
          }}
        />
        <Button size="touch" type="submit" disabled={!canRun || text === null || text === ''}>
          {t('tempo.set')}
        </Button>
        {invalid ? (
          <span className={controls.error} role="alert">
            {t('tempo.invalid')}
          </span>
        ) : null}
      </form>
    </section>
  );
}
