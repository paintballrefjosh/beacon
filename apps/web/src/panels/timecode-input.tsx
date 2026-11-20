import type { TimecodeRate } from '@beacon/core';
import type { InputHTMLAttributes } from 'react';
import { maskTimecode } from '../lib/timecode.js';
import controls from '../ui/controls.module.css';
import styles from './timecode.module.css';

type NativeProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type' | 'inputMode'
>;

/**
 * A timecode field: type the digits and the colons appear (`00010000` becomes `00:01:00:00`);
 * a `;` before the frames makes it drop-frame. At 29.97 fps the separator is always `;`.
 */
export function TimecodeInput(
  props: NativeProps & {
    value: string;
    onValueChange: (value: string) => void;
    rate?: TimecodeRate | undefined;
  },
) {
  const { value, onValueChange, rate, className, ...rest } = props;
  const dropFrame = rate === 29.97;
  return (
    <input
      {...rest}
      className={`${controls.input} ${styles.mono} ${className ?? ''}`}
      value={value}
      inputMode="numeric"
      autoComplete="off"
      spellCheck={false}
      maxLength={11}
      placeholder={rest.placeholder ?? (dropFrame ? '00:00:00;00' : '00:00:00:00')}
      onChange={(event) => onValueChange(maskTimecode(event.target.value, rate))}
    />
  );
}
