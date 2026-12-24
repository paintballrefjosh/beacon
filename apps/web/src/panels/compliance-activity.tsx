import { useTranslation } from 'react-i18next';
import { useLimitActivity } from '../api/limits.js';
import { useFixtures } from '../api/rig-queries.js';
import { formatDateTime } from '../i18n/format.js';
import { auditHitText, auditLightsText, commandTitle } from '../lib/limit-audit-text.js';
import { Button } from '../ui/button.js';
import panel from '../ui/panel.module.css';
import styles from './compliance.module.css';

/** What admins did past a limit in the open show, from the audit log. */
export function ComplianceActivity() {
  const { t } = useTranslation();
  const log = useLimitActivity();
  const fixtures = useFixtures().data;
  const entries = log.data?.pages.flatMap((page) => page.entries) ?? [];
  return (
    <>
      <div className={panel.toolbar}>
        <p className={styles.intro}>{t('compliance.activityIntro')}</p>
        <Button disabled={log.isFetching} onClick={() => void log.refetch()}>
          {t('admin.audit.refresh')}
        </Button>
      </div>
      {log.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
      {log.isPending ? <p>{t('common.loading')}</p> : null}
      {log.data && entries.length === 0 && !log.hasNextPage ? (
        <div className={panel.empty}>
          <p>{t('compliance.activityEmpty')}</p>
        </div>
      ) : null}
      <ul className={styles.list}>
        {entries.map(({ id, at, by, via, command, hits }) => (
          <li key={id} className={styles.item}>
            <div className={styles.text}>
              <span className={styles.where}>
                {via === 'ui'
                  ? by
                  : t('compliance.activityVia', { by, via: via === 'mcp' ? 'AI' : via })}
                {': '}
                {commandTitle(command)}
              </span>
              {hits.map((hit, index) => (
                <span key={index}>
                  {[`${hit.ruleName}: ${auditHitText(t, hit)}`, auditLightsText(t, fixtures, hit)]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              ))}
              <time className={styles.detail} dateTime={at}>
                {formatDateTime(at)}
              </time>
            </div>
          </li>
        ))}
      </ul>
      {log.hasNextPage ? (
        <Button disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
          {t('admin.audit.loadMore')}
        </Button>
      ) : null}
    </>
  );
}
