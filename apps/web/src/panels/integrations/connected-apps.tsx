import { APP_DIRECTIONS } from '@beacon/core';
import type { AppDirection } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { appSetDirection, useApps } from '../../api/apps.js';
import { useCommand } from '../../api/use-command.js';
import { formatDateTime } from '../../i18n/format.js';
import { queryKeys } from '../../lib/changes.js';
import controls from '../../ui/controls.module.css';
import panel from '../../ui/panel.module.css';

/** Integrations > Apps: programs that use the API and offer macros, such as the slides app. */
export function ConnectedApps() {
  const { t } = useTranslation();
  const apps = useApps();
  const setDirection = useCommand(appSetDirection, { invalidate: [queryKeys.apps] });

  return (
    <section className={panel.section} aria-labelledby="apps-title">
      <h2 id="apps-title" className={panel.sectionTitle}>
        {t('apps.title')}
      </h2>
      <p className={controls.hint}>{t('apps.intro')}</p>
      {apps.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
      {apps.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
      {apps.data?.length === 0 ? <div className={panel.empty}>{t('apps.empty')}</div> : null}
      {apps.data && apps.data.length > 0 ? (
        <table className={panel.table}>
          <thead>
            <tr>
              <th scope="col">{t('apps.name')}</th>
              <th scope="col">{t('apps.status')}</th>
              <th scope="col">{t('apps.macros')}</th>
              <th scope="col">{t('apps.direction')}</th>
            </tr>
          </thead>
          <tbody>
            {apps.data.map((app) => (
              <tr key={app.id} data-testid={`app-row-${app.name}`}>
                <td>
                  <strong>{app.name}</strong>
                </td>
                <td>
                  {app.connected
                    ? t('apps.online')
                    : t('apps.offlineSince', { time: formatDateTime(app.seenAt) })}
                </td>
                <td title={app.macros.map((macro) => macro.name).join('\n')}>
                  {app.macros.length}
                </td>
                <td>
                  <select
                    className={controls.select}
                    aria-label={t('apps.directionFor', { name: app.name })}
                    value={app.direction}
                    disabled={setDirection.isPending}
                    onChange={(event) =>
                      setDirection.mutate({
                        appId: app.id,
                        direction: event.target.value as AppDirection,
                      })
                    }
                  >
                    {APP_DIRECTIONS.map((direction) => (
                      <option key={direction} value={direction}>
                        {t(`apps.directions.${direction}`)}
                      </option>
                    ))}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}
