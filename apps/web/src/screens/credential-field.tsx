import { useTranslation } from 'react-i18next';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { Keypad } from './keypad.js';
import styles from './auth.module.css';

export type CredentialMode = 'pin' | 'password';

export interface CredentialFieldProps {
  mode: CredentialMode;
  onModeChange: (mode: CredentialMode) => void;
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  disabled?: boolean;
  submitLabel: string;
  /** `new-password` for setup, `current-password` for login. */
  autoComplete: 'current-password' | 'new-password';
}

/** PIN (with an on-screen keypad) or password entry. */
export function CredentialField(props: CredentialFieldProps) {
  const { t } = useTranslation();
  const { mode, onModeChange, value, onChange, onSubmit, disabled, submitLabel, autoComplete } =
    props;
  const switchMode = () => {
    onChange('');
    onModeChange(mode === 'pin' ? 'password' : 'pin');
  };
  return (
    <div className={styles.credential}>
      <Field label={mode === 'pin' ? t('auth.pin') : t('auth.password')}>
        <input
          className={`${controls.input} ${mode === 'pin' ? styles.pinInput : ''}`}
          type="password"
          value={value}
          disabled={disabled}
          autoComplete={autoComplete}
          // The keypad is the primary input for PINs; do not pop the virtual keyboard.
          inputMode={mode === 'pin' ? 'none' : 'text'}
          onChange={(event) => {
            const next = event.target.value;
            onChange(mode === 'pin' ? next.replace(/\D/g, '') : next);
          }}
        />
      </Field>
      {mode === 'pin' ? (
        <Keypad
          value={value}
          onChange={onChange}
          {...(onSubmit ? { onSubmit } : {})}
          disabled={disabled ?? false}
          submitLabel={submitLabel}
        />
      ) : null}
      <Button variant="ghost" onClick={switchMode} disabled={disabled}>
        {mode === 'pin' ? t('auth.usePassword') : t('auth.usePin')}
      </Button>
    </div>
  );
}
