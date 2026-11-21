import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import controls from '../../ui/controls.module.css';
import { Field } from '../../ui/field.js';

export interface NumFieldProps {
  label: string;
  value: number;
  onCommit: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  /** The value must be above `min` (not equal to it). */
  exclusiveMin?: boolean;
  testId?: string;
}

const format = (n: number): string => String(Math.round(n * 10_000) / 10_000);

/**
 * A number input that applies each valid edit at once (the 3D view follows while typing) and
 * says what is wrong with an invalid one without sending it. It follows `value` when that
 * changes elsewhere (undo, another operator), except while it has the focus.
 */
export function NumField(props: NumFieldProps) {
  const { t } = useTranslation();
  const { value, onCommit, min = -100_000, max = 100_000, exclusiveMin = false } = props;
  const [text, setText] = useState(() => format(value));
  const focused = useRef(false);
  const shown = useRef(value);

  useEffect(() => {
    if (value === shown.current) return;
    shown.current = value;
    if (!focused.current) setText(format(value));
  }, [value]);

  const parsed = text.trim() === '' ? Number.NaN : Number(text);
  const valid = Number.isFinite(parsed) && (exclusiveMin ? parsed > min : parsed >= min);
  const inRange = valid && parsed <= max;
  const error = inRange
    ? undefined
    : exclusiveMin && min === 0
      ? t('scene.invalidPositive', { max })
      : t('scene.invalidRange', { min, max });

  return (
    <Field label={props.label} error={error}>
      <input
        className={controls.input}
        type="number"
        inputMode="decimal"
        step={props.step ?? 0.1}
        value={text}
        data-testid={props.testId}
        onFocus={() => {
          focused.current = true;
        }}
        onBlur={() => {
          focused.current = false;
          if (inRange) setText(format(parsed));
          else setText(format(shown.current));
        }}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          const n = next.trim() === '' ? Number.NaN : Number(next);
          const ok = Number.isFinite(n) && (exclusiveMin ? n > min : n >= min) && n <= max;
          if (ok) {
            shown.current = n;
            onCommit(n);
          }
        }}
      />
    </Field>
  );
}
