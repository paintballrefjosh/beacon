import { useTranslation } from 'react-i18next';
import styles from './live-held-chip.module.css';

/**
 * The legend of the small "L" mark on the 2D plan and the 3D visualizer: how many of the
 * fixtures on screen Live is holding, with the explanation as its tooltip. Nothing when none.
 */
export function LiveHeldChip({ count, testId }: { count: number; testId?: string }) {
  const { t } = useTranslation();
  if (count === 0) return null;
  return (
    <span
      className={styles.chip}
      title={t('liveHolds.legendHint')}
      data-testid={testId}
      data-count={count}
    >
      <span className={styles.mark} aria-hidden="true">
        {t('liveHolds.badge')}
      </span>
      {t('liveHolds.legend', { count })}
    </span>
  );
}
