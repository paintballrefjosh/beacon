import { programmerSetAttribute, programmerSetIntensity } from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAllowedBand, usePresetsOnly } from '../../api/limits.js';
import { clamp01, percent, programmedValues, summarizeRaw } from '../../lib/programmer-model.js';
import { useOptimisticValue, useThrottledSender } from '../../lib/use-live-value.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { Fader } from '../../ui/fader.js';
import { LimitText } from '../../ui/limit-mark.js';
import styles from '../programmer.module.css';
import { SectionFrame } from './section.js';
import type { SectionProps } from './section.js';

const QUICK_LEVELS = [0, 0.25, 0.5, 0.75, 1] as const;

/** What the field shows: the level in percent, or nothing (a placeholder shows instead). */
function shownText(blank: boolean, level: number): string {
  return blank ? '' : String(percent(level));
}

/** The percent the user typed (a trailing % and a decimal comma are fine), or null. */
export function parsePercent(text: string): number | null {
  const cleaned = text.trim().replace(/%$/, '').trim().replace(',', '.');
  if (cleaned === '') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : null;
}

interface IntensityInputProps {
  /** The level shown now, 0..1. */
  level: number;
  /** Nothing to show: the selection is mixed or has no intensity set. */
  blank: boolean;
  mixed: boolean;
  disabled: boolean;
  onApply: (level: number) => void;
}

/**
 * The intensity in percent as a number you can type. It applies on Enter or when focus leaves
 * the field (not on every keystroke); text that is not a number goes back to the current value,
 * a number outside 0 to 100 is clamped and Escape drops the edit.
 */
function IntensityInput({ level, blank, mixed, disabled, onApply }: IntensityInputProps) {
  const { t } = useTranslation();
  const shown = shownText(blank, level);
  const [text, setText] = useState(shown);
  const focused = useRef(false);
  const skip = useRef(false);

  // Follow the data while the user is not typing.
  useEffect(() => {
    if (!focused.current) setText(shown);
  }, [shown]);

  const commit = (typed: string) => {
    focused.current = false;
    const next = skip.current ? null : parsePercent(typed);
    skip.current = false;
    // Anything that is not a change goes back to what is shown.
    if (next === null || typed.trim() === shown) {
      setText(shown);
      return;
    }
    onApply(next / 100);
    // Show the clamped number now; the level then follows the server's answer.
    setText(String(next));
  };

  return (
    <input
      className={`${controls.input} ${styles.intensityInput}`}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      aria-label={t('programmer.intensityInput')}
      title={t('programmer.intensityInputHint')}
      placeholder={mixed ? t('programmer.mixed') : '—'}
      disabled={disabled}
      value={text}
      onFocus={(event) => {
        focused.current = true;
        event.currentTarget.select();
      }}
      onChange={(event) => setText(event.target.value)}
      onBlur={(event) => commit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          skip.current = true;
          event.currentTarget.blur();
        }
      }}
    />
  );
}

/**
 * Intensity: a big fader, quick levels, relative steps and a typed percent
 * (`programmer.setIntensity`).
 */
export function IntensitySection({ layout, values, canEdit, run, release }: SectionProps) {
  const { t } = useTranslation();
  const ids = layout.intensity?.fixtureIds ?? [];
  const summary = summarizeRaw(programmedValues(values, ids, ['Dimmer']));
  const active = programmedValues(values, ids, ['Dimmer']).length > 0;
  const serverLevel = summary.kind === 'value' ? summary.value : 0;
  const [level, setLevel, optimistic] = useOptimisticValue(serverLevel);
  const presetsOnly = usePresetsOnly(ids, 'Dimmer');
  const disabled = !canEdit || ids.length === 0 || presetsOnly?.holds === true;
  const allowed = useAllowedBand(ids, 'Dimmer');

  const send = useThrottledSender((value: number) => {
    void run(programmerSetIntensity, { fixtureIds: ids, level: value });
  });

  const move = (value: number) => {
    setLevel(value);
    send.push(value);
  };
  const jump = (value: number) => {
    setLevel(value);
    send.cancel();
    void run(programmerSetIntensity, { fixtureIds: ids, level: value });
  };
  const step = (delta: number) => {
    setLevel(clamp01(level + delta));
    send.cancel();
    void run(programmerSetAttribute, {
      fixtureIds: ids,
      attribute: 'Dimmer',
      value: { kind: 'relative', delta },
    });
  };

  return (
    <SectionFrame
      title={t('programmer.intensity')}
      active={active}
      testId="intensity"
      onRelease={() => release(['Dimmer'], ids)}
    >
      {presetsOnly ? (
        <LimitText>{t('limits.mark.presetsOnly', { rules: presetsOnly.names })}</LimitText>
      ) : null}
      <div className={styles.intensityRow}>
        <div className={styles.intensityFader}>
          <Fader
            big
            label={t('programmer.intensityFader')}
            value={level}
            active={active}
            allowed={allowed}
            disabled={disabled}
            onChange={move}
            onCommit={() => send.flush()}
          />
        </div>
      </div>
      <div className={styles.levelRow} role="group" aria-label={t('programmer.quickLevels')}>
        {QUICK_LEVELS.map((quick) => (
          <Button
            key={quick}
            size="touch"
            disabled={disabled}
            aria-label={
              quick === 1
                ? t('programmer.levelFull')
                : t('programmer.levelPercent', { n: quick * 100 })
            }
            onClick={() => jump(quick)}
          >
            {quick === 1 ? t('programmer.full') : `${quick * 100}`}
          </Button>
        ))}
        <IntensityInput
          level={level}
          blank={
            !optimistic && (summary.kind !== 'value' || summary.mixed || (!active && level <= 0))
          }
          mixed={!optimistic && summary.kind === 'value' && summary.mixed}
          disabled={disabled}
          onApply={jump}
        />
      </div>
      <div className={styles.buttonRow}>
        <Button
          size="touch"
          disabled={disabled}
          aria-label={t('programmer.minus10')}
          onClick={() => step(-0.1)}
        >
          −10%
        </Button>
        <Button
          size="touch"
          disabled={disabled}
          aria-label={t('programmer.plus10')}
          onClick={() => step(0.1)}
        >
          +10%
        </Button>
      </div>
    </SectionFrame>
  );
}
