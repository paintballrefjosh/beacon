import { useTranslation } from 'react-i18next';
import { BackspaceIcon } from '../ui/icons.js';
import styles from './keypad.module.css';

export interface KeypadProps {
  value: string;
  onChange: (value: string) => void;
  /** Called by the enter key. */
  onSubmit?: () => void;
  maxLength?: number;
  disabled?: boolean;
  /** Label of the enter key (screen readers). */
  submitLabel: string;
}

const DIGITS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

/** An on-screen numeric keypad with 64 px keys, for PIN entry on tablets. */
export function Keypad({
  value,
  onChange,
  onSubmit,
  maxLength = 12,
  disabled,
  submitLabel,
}: KeypadProps) {
  const { t } = useTranslation();
  const press = (digit: string) => {
    if (value.length < maxLength) onChange(value + digit);
  };
  return (
    <div className={styles.pad} role="group" aria-label={t('keypad.label')}>
      {DIGITS.map((digit) => (
        <button
          key={digit}
          type="button"
          className={styles.key}
          disabled={disabled}
          onClick={() => press(digit)}
        >
          {digit}
        </button>
      ))}
      <button
        type="button"
        className={`${styles.key} ${styles.secondary}`}
        disabled={disabled || value.length === 0}
        aria-label={t('keypad.backspace')}
        onClick={() => onChange(value.slice(0, -1))}
      >
        <BackspaceIcon size={24} />
      </button>
      <button type="button" className={styles.key} disabled={disabled} onClick={() => press('0')}>
        0
      </button>
      <button
        type="button"
        className={`${styles.key} ${styles.enter}`}
        disabled={disabled || value.length === 0 || !onSubmit}
        aria-label={submitLabel}
        onClick={() => onSubmit?.()}
      >
        ✓
      </button>
    </div>
  );
}
