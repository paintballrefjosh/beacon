import { useTranslation } from 'react-i18next';
import { pcoFailure } from '../api/pco.js';
import { useCan } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { useOpenPanel } from './open-panel.js';
import styles from './pco-import.module.css';

/**
 * A Planning Center failure in plain language, with the next step: Admins get a button to the
 * connection settings, everybody else is told to ask an Admin. A rate limit says when to retry.
 */
export function PcoErrorNotice(props: { error: unknown; onBeforeOpenSettings?: () => void }) {
  const { t } = useTranslation();
  const can = useCan();
  const openPanel = useOpenPanel();
  const failure = pcoFailure(props.error);
  const isAdmin = can('integrations.manage');

  if (failure.kind === 'rateLimited') {
    return (
      <div className={controls.errorBanner} role="alert" data-pco-error="rateLimited">
        {failure.retryAfterSec !== null
          ? t('pco.error.rateLimitedIn', { seconds: Math.ceil(failure.retryAfterSec) })
          : t('pco.error.rateLimited')}
      </div>
    );
  }
  if (failure.kind === 'tokenRejected' || failure.kind === 'notConfigured') {
    return (
      <div className={controls.errorBanner} role="alert" data-pco-error={failure.kind}>
        <p className={styles.errorText}>
          {failure.kind === 'tokenRejected'
            ? t('pco.error.tokenRejected')
            : t('pco.error.notConfigured')}
        </p>
        {isAdmin ? (
          <Button
            onClick={() => {
              props.onBeforeOpenSettings?.();
              openPanel('integrations');
            }}
          >
            {t('pco.error.openSettings')}
          </Button>
        ) : (
          <p className={styles.errorText}>{t('pco.error.askAdmin')}</p>
        )}
      </div>
    );
  }
  return (
    <div className={controls.errorBanner} role="alert" data-pco-error="other">
      {errorMessage(t, props.error)}
    </div>
  );
}
