import { cloneElement, isValidElement, useId } from 'react';
import type { ReactElement, ReactNode } from 'react';
import styles from './controls.module.css';

export { styles as controlStyles };

export interface FieldProps {
  label: string;
  /** A single form control; it receives `id`, `aria-invalid` and `aria-describedby`. */
  children: ReactElement<Record<string, unknown>>;
  error?: string | undefined;
  hint?: string | undefined;
  className?: string;
  /** What the setting does, shown on hover over the label or the control. */
  tip?: string | undefined;
}

/** A labelled form control with an inline error message. */
export function Field({ label, children, error, hint, className, tip }: FieldProps) {
  const id = useId();
  const describedBy = [error ? `${id}-error` : '', hint ? `${id}-hint` : '']
    .filter(Boolean)
    .join(' ');
  const control = isValidElement(children)
    ? cloneElement(children, {
        id,
        ...(error ? { 'aria-invalid': true } : {}),
        ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      })
    : children;
  return (
    <div className={`${styles.field} ${className ?? ''}`} title={tip}>
      <label className={styles.label} htmlFor={id}>
        {label}
      </label>
      {control}
      {hint ? (
        <span id={`${id}-hint`} className={styles.hint}>
          {hint}
        </span>
      ) : null}
      {error ? (
        <span id={`${id}-error`} className={styles.error} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function ErrorBanner({ title, items }: { title: ReactNode; items?: string[] }) {
  return (
    <div className={styles.errorBanner} role="alert">
      {title}
      {items && items.length > 0 ? (
        <ul>
          {items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
