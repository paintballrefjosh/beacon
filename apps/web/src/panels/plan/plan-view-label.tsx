import { useTranslation } from 'react-i18next';
import type { PlanView } from '../../api/plan-looks.js';
import styles from './plan-view-label.module.css';

/**
 * Says what the plan or the 3D view is showing (SPEC §5.4): the stage, a cue that is not on
 * stage, or blind edits. A cue asked for with "Preview this change" has a Show stage button.
 */
export function PlanViewLabel({ view, testId }: { view: PlanView; testId: string }) {
  const { t } = useTranslation();
  return (
    <span
      className={`${styles.pill} ${styles[view.tone]}`}
      role="status"
      data-testid={testId}
      data-state={view.kind}
    >
      <span className={styles.dot} aria-hidden="true" />
      <span className={styles.text}>{view.label}</span>
      {view.canShowStage ? (
        <button
          type="button"
          className={styles.action}
          data-testid={`${testId}-show-stage`}
          onClick={view.showStage}
        >
          {t('plan.view.showStage')}
        </button>
      ) : null}
    </span>
  );
}
