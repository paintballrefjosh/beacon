import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useClient } from '../api/session.js';
import { BeaconLogo } from '../ui/beacon-logo.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { restoreMenuFocus } from './menu-focus.js';
import styles from './about-dialog.module.css';

/** Help > About Beacon: version, licence and the credit the fixture library asks for. */
export function AboutDialog(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation();
  const client = useClient();
  const health = useQuery({
    queryKey: ['health'],
    queryFn: () => client.health(),
    enabled: props.open,
    staleTime: 60_000,
  });
  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t('about.title')}
      onCloseAutoFocus={restoreMenuFocus}
      footer={
        <Button size="touch" variant="primary" onClick={() => props.onOpenChange(false)}>
          {t('common.close')}
        </Button>
      }
    >
      <div className={styles.head}>
        <BeaconLogo size={56} />
        <div>
          <div className={styles.name}>{t('app.name')}</div>
          <div className={styles.muted} data-testid="about-version">
            {health.data
              ? t('about.version', { version: health.data.version })
              : health.isError
                ? t('about.versionUnknown')
                : t('common.loading')}
          </div>
        </div>
      </div>
      <p>{t('about.tagline')}</p>
      <dl className={styles.facts}>
        <dt>{t('about.licenseLabel')}</dt>
        <dd>{t('about.license')}</dd>
        <dt>{t('about.fixturesLabel')}</dt>
        <dd>
          {t('about.fixtures')}{' '}
          <a href="https://open-fixture-library.org" target="_blank" rel="noreferrer">
            {t('about.fixturesLink')}
          </a>
        </dd>
      </dl>
    </Modal>
  );
}
