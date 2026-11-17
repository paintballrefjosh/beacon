import { useTranslation } from 'react-i18next';
import styles from './auth.module.css';

/** The Beacon logo mark and wordmark. */
export function BrandMark({ titleId }: { titleId?: string }) {
  const { t } = useTranslation();
  return (
    <div className={styles.brand}>
      <svg width="36" height="36" viewBox="0 0 32 32" aria-hidden="true">
        <circle cx="16" cy="16" r="5" fill="currentColor" />
        <path
          d="M16 4v5M16 23v5M4 16h5M23 16h5M7.5 7.5l3.5 3.5M21 21l3.5 3.5M24.5 7.5L21 11M11 21l-3.5 3.5"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
      <h1 id={titleId}>{t('app.name')}</h1>
    </div>
  );
}
