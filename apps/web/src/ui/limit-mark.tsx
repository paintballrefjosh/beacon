import { useTranslation } from 'react-i18next';
import styles from './limit-mark.module.css';

/** The small mark on something with values past a limit; the limits' names are its tooltip. */
export function LimitMark({ label }: { label: string }) {
  return (
    <span className={styles.mark} role="img" aria-label={label} title={label} data-mark="limit">
      !
    </span>
  );
}

/** The mark of a preset an admin approved. */
export function ApprovedMark({ by }: { by: string }) {
  const { t } = useTranslation();
  const label = t('limits.mark.approved', { by });
  return (
    <span
      className={`${styles.mark} ${styles.approved}`}
      role="img"
      aria-label={label}
      title={label}
      data-mark="approved"
    >
      ✓
    </span>
  );
}

/** Says that a control is off (or, for an admin, meant to be left alone) because of a limit. */
export function LimitText({ children }: { children: string }) {
  return (
    <p className={styles.note} role="note">
      {children}
    </p>
  );
}
