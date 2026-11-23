import { useEffect, useId, useRef, useState } from 'react';
import controls from '../ui/controls.module.css';
import styles from './fixture-inspector.module.css';

const MIXED = '—';

export interface CommitFieldProps {
  label: string;
  /** What the field shows now: the common value, or nothing when mixed. */
  value: string;
  mixed: boolean;
  disabled: boolean;
  type?: 'text' | 'number' | 'textarea';
  unit?: string;
  /** Validate and apply `text`; return an error message to keep the field open, or `null`. */
  onCommit: (text: string) => string | null | Promise<string | null>;
}

/** A text field that applies its value when focus leaves it or Enter is pressed. */
export function CommitField({
  label,
  value,
  mixed,
  disabled,
  type = 'text',
  unit,
  onCommit,
}: CommitFieldProps) {
  const id = useId();
  const [text, setText] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const focused = useRef(false);

  // Follow the data while the user is not typing.
  useEffect(() => {
    if (!focused.current) {
      setText(value);
      setError(null);
    }
  }, [value]);

  const commit = () => {
    focused.current = false;
    if (text === value) {
      setError(null);
      return;
    }
    if (mixed && text === '') return;
    const result = onCommit(text);
    if (typeof result === 'string' || result === null) setError(result);
    else void result.then(setError);
  };

  const common = {
    id,
    className: type === 'textarea' ? `${controls.input} ${styles.textarea}` : controls.input,
    value: text,
    disabled,
    placeholder: mixed ? MIXED : undefined,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': error ? `${id}-error` : undefined,
    onFocus: () => {
      focused.current = true;
    },
    onBlur: commit,
  };

  return (
    <div className={controls.field}>
      <label className={controls.label} htmlFor={id}>
        {label}
        {unit ? <span className={styles.unit}> ({unit})</span> : null}
      </label>
      {type === 'textarea' ? (
        <textarea {...common} rows={3} onChange={(event) => setText(event.target.value)} />
      ) : (
        <input
          {...common}
          type="text"
          inputMode={type === 'number' ? 'decimal' : undefined}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') {
              setText(value);
              setError(null);
              event.currentTarget.blur();
            }
          }}
        />
      )}
      {error ? (
        <span id={`${id}-error`} className={controls.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
