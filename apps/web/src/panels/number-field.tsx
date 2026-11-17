import { useEffect, useState } from 'react';
import controls from '../ui/controls.module.css';

export interface NumberFieldProps {
  value: number;
  /** Called with each valid number as the user types; invalid text is held back. */
  onCommit: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  'aria-label': string;
  className?: string;
  disabled?: boolean;
  id?: string;
}

/**
 * A number input that lets you clear it and type again. A plain controlled `type=number` snaps
 * back as soon as the box is empty; this keeps the text locally and only reports valid numbers.
 */
export function NumberField({
  value,
  onCommit,
  min,
  max,
  step,
  className,
  ...rest
}: NumberFieldProps) {
  const [text, setText] = useState(String(value));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(String(value));
  }, [value, focused]);
  return (
    <input
      {...rest}
      className={`${controls.input} ${className ?? ''}`}
      type="number"
      inputMode="decimal"
      {...(min !== undefined ? { min } : {})}
      {...(max !== undefined ? { max } : {})}
      {...(step !== undefined ? { step } : {})}
      value={text}
      onFocus={(event) => {
        setFocused(true);
        event.currentTarget.select();
      }}
      onBlur={() => {
        setFocused(false);
        setText(String(value));
      }}
      onChange={(event) => {
        setText(event.target.value);
        const next = event.target.value.trim() === '' ? Number.NaN : Number(event.target.value);
        if (Number.isFinite(next)) onCommit(next);
      }}
    />
  );
}
