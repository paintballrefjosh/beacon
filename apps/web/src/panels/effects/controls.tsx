import type { ColorIntent, EffectRate } from '@beacon/core';
import type { ReactNode } from 'react';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { COLOR_SWATCHES, parseHex } from '../../lib/color-math.js';
import { RATE_MULTIPLIERS, formatMultiplier, hexIntent, intentHex } from '../../lib/fx-model.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { CloseIcon, PlusIcon } from '../../ui/icons.js';
import { NumberField } from '../number-field.js';
import styles from '../effects.module.css';

/** The most colors one chase can have. */
export const MAX_CHASE_COLORS = 16;

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  /** What the choice does, shown on hover (default: the label). */
  tip?: string;
}

/** A row of big choice buttons (waveforms, shapes, kinds): one is pressed. */
export function IconChoices<T extends string>(props: {
  label: string;
  value: T;
  options: readonly ChoiceOption<T>[];
  onChange: (value: T) => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <div
      className={styles.choices}
      role="group"
      aria-label={props.label}
      data-testid={props.testId}
    >
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={styles.choice}
          aria-pressed={props.value === option.value}
          disabled={props.disabled}
          title={option.tip ?? option.label}
          data-value={option.value}
          onClick={() => props.onChange(option.value)}
        >
          {option.icon}
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}

/** A labelled number input with a slider next to it (the slider is an alternative, not required). */
export function RangeNumber(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  onChange: (value: number) => void;
  disabled?: boolean;
  error?: string | undefined;
  hint?: string | undefined;
  /** What the setting does, shown on hover. */
  tip?: string | undefined;
}) {
  const id = useId();
  return (
    <div className={styles.range} title={props.tip}>
      <label className={controls.label} htmlFor={id}>
        {props.label}
      </label>
      <div className={styles.rangeRow}>
        <input
          type="range"
          className={styles.slider}
          min={props.min}
          max={props.max}
          step={props.step}
          value={Math.min(props.max, Math.max(props.min, props.value))}
          aria-label={props.label}
          disabled={props.disabled}
          onChange={(event) => props.onChange(Number(event.target.value))}
        />
        <NumberField
          id={id}
          aria-label={props.label}
          className={styles.numberInput}
          value={Math.round(props.value * 1000) / 1000}
          min={props.min}
          max={props.max}
          step={props.step}
          disabled={props.disabled ?? false}
          onCommit={props.onChange}
        />
        {props.unit ? <span className={styles.unit}>{props.unit}</span> : null}
      </div>
      {props.hint ? <span className={controls.hint}>{props.hint}</span> : null}
      {props.error ? (
        <span className={controls.error} role="alert">
          {props.error}
        </span>
      ) : null}
    </div>
  );
}

/** BPM shown for a rate in cycles per second, and back. */
const toBpm = (hz: number): number => Math.round(hz * 60_000) / 1000;

/** Following the global tempo (a multiplier of the beat) or the effect's own BPM. */
export function RateControl(props: {
  rate: EffectRate;
  onChange: (rate: EffectRate) => void;
  error?: string | undefined;
}) {
  const { t } = useTranslation();
  const { rate } = props;
  return (
    <div className={styles.rate}>
      <div className={styles.segmented} role="group" aria-label={t('fx.rate.mode')}>
        <button
          type="button"
          className={styles.segment}
          aria-pressed={rate.mode === 'tempo'}
          title={t('fx.tips.rate.tempo')}
          onClick={() => props.onChange({ mode: 'tempo', multiplier: 1 })}
        >
          {t('fx.rate.tempo')}
        </button>
        <button
          type="button"
          className={styles.segment}
          aria-pressed={rate.mode === 'hz'}
          title={t('fx.tips.rate.bpm')}
          onClick={() => props.onChange({ mode: 'hz', hz: 2 })}
        >
          {t('fx.rate.bpm')}
        </button>
      </div>
      {rate.mode === 'tempo' ? (
        <>
          <div className={styles.choices} role="group" aria-label={t('fx.rate.multiplier')}>
            {RATE_MULTIPLIERS.map((m) => (
              <button
                key={m}
                type="button"
                className={styles.chip}
                aria-pressed={rate.multiplier === m}
                title={t('fx.tips.rate.multiplier')}
                aria-label={t('fx.rate.multiplierOption', { value: formatMultiplier(m) })}
                onClick={() => props.onChange({ mode: 'tempo', multiplier: m })}
              >
                {formatMultiplier(m)}
              </button>
            ))}
          </div>
          <div className={styles.inline} title={t('fx.tips.rate.custom')}>
            <NumberField
              aria-label={t('fx.rate.custom')}
              className={styles.numberInput}
              value={rate.multiplier}
              min={0.0625}
              max={64}
              step={0.25}
              onCommit={(multiplier) => props.onChange({ mode: 'tempo', multiplier })}
            />
            <span className={styles.unit}>{t('fx.rate.cyclesPerBeat')}</span>
          </div>
        </>
      ) : (
        <div className={styles.inline} title={t('fx.tips.rate.bpmValue')}>
          <NumberField
            aria-label={t('fx.rate.bpmValue')}
            className={styles.numberInput}
            value={toBpm(rate.hz)}
            min={1}
            max={6000}
            step={1}
            onCommit={(bpm) => props.onChange({ mode: 'hz', hz: bpm / 60 })}
          />
          <span className={styles.unit}>{t('fx.rate.bpmUnit')}</span>
        </div>
      )}
      {props.error ? (
        <span className={controls.error} role="alert">
          {props.error}
        </span>
      ) : null}
    </div>
  );
}

/** The ordered color list of a chase: pick, add (swatches or any color), reorder, remove. */
export function ChaseColors(props: {
  colors: readonly ColorIntent[];
  onChange: (colors: ColorIntent[]) => void;
  error?: string | undefined;
}) {
  const { t } = useTranslation();
  const { colors } = props;
  const set = (index: number, hex: string) => {
    if (!parseHex(hex)) return;
    props.onChange(colors.map((c, i) => (i === index ? hexIntent(hex) : c)));
  };
  const move = (index: number, by: -1 | 1) => {
    const next = [...colors];
    const target = index + by;
    if (target < 0 || target >= next.length) return;
    const moved = next[index] as ColorIntent;
    next[index] = next[target] as ColorIntent;
    next[target] = moved;
    props.onChange(next);
  };
  const full = colors.length >= MAX_CHASE_COLORS;
  return (
    <div className={styles.colors}>
      <ol className={styles.colorList} aria-label={t('fx.colors.list')}>
        {colors.map((color, index) => (
          <li key={index} className={styles.colorItem} data-color={intentHex(color)}>
            <span className={styles.colorIndex}>{index + 1}</span>
            <input
              type="color"
              className={styles.colorInput}
              value={intentHex(color)}
              aria-label={t('fx.colors.colorN', { n: index + 1 })}
              onChange={(event) => set(index, event.target.value)}
            />
            <Button
              variant="ghost"
              aria-label={t('fx.colors.earlier', { n: index + 1 })}
              disabled={index === 0}
              onClick={() => move(index, -1)}
            >
              {t('fx.colors.up')}
            </Button>
            <Button
              variant="ghost"
              aria-label={t('fx.colors.later', { n: index + 1 })}
              disabled={index === colors.length - 1}
              onClick={() => move(index, 1)}
            >
              {t('fx.colors.down')}
            </Button>
            <Button
              variant="ghost"
              aria-label={t('fx.colors.remove', { n: index + 1 })}
              disabled={colors.length <= 1}
              onClick={() => props.onChange(colors.filter((_, i) => i !== index))}
            >
              <CloseIcon size={14} />
            </Button>
          </li>
        ))}
      </ol>
      <div className={styles.swatchRow} role="group" aria-label={t('fx.colors.add')}>
        <span className={styles.swatchLabel}>
          <PlusIcon size={14} />
          {t('fx.colors.add')}
        </span>
        {COLOR_SWATCHES.map((swatch) => (
          <button
            key={swatch.key}
            type="button"
            className={styles.swatch}
            style={{ background: swatch.hex }}
            disabled={full}
            aria-label={t('fx.colors.addSwatch', { name: t(`programmer.swatch.${swatch.key}`) })}
            title={t(`programmer.swatch.${swatch.key}`)}
            onClick={() => props.onChange([...colors, hexIntent(swatch.hex)])}
          />
        ))}
      </div>
      {props.error ? (
        <span className={controls.error} role="alert">
          {props.error}
        </span>
      ) : null}
    </div>
  );
}
