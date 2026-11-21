import type { MvrFixturePreview, MvrPreview } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { formatFixed } from '../../i18n/format.js';
import { formatAddress } from '../../lib/patch-rows.js';
import styles from './mvr-import-dialog.module.css';

/** Rows drawn in the table; a rig import has hundreds, and the summary already counts them all. */
const MAX_ROWS = 300;

function ProfileCell({ fixture }: { fixture: MvrFixturePreview }) {
  const { t } = useTranslation();
  const { profile } = fixture;
  const name = profile.name ?? profile.gdtfSpec ?? '';
  return (
    <>
      <span
        className={`${styles.chip} ${styles[`profile_${profile.status}`]}`}
        data-testid={`mvr-profile-${fixture.number}`}
        data-status={profile.status}
      >
        {t(`mvr.profile.${profile.status}`)}
      </span>
      {name ? <span className={styles.sub}>{name}</span> : null}
      {profile.status === 'missing' ? (
        <span className={styles.reason}>
          {fixture.skipReason ?? t('mvr.profile.missingReason')}
        </span>
      ) : null}
    </>
  );
}

/** The result of a dry run: counts, warnings, the fixture table and the geometry in the file. */
export function MvrPreviewView(props: { preview: MvrPreview; refreshing: boolean }) {
  const { t } = useTranslation();
  const { preview, refreshing } = props;
  const { summary } = preview;
  const rows = preview.fixtures.slice(0, MAX_ROWS);
  const used = preview.geometry.filter((g) => g.status === 'used');

  return (
    <div className={styles.preview} aria-busy={refreshing} data-refreshing={String(refreshing)}>
      <p className={styles.summary} role="status" data-testid="mvr-summary">
        {t('mvr.summary', {
          fixtures: summary.fixtures,
          add: summary.add,
          update: summary.update,
          skip: summary.skip,
        })}
        {summary.profilesImported > 0
          ? ` · ${t('mvr.summaryProfiles', { count: summary.profilesImported })}`
          : ''}
        {summary.patchConflicts > 0 ? (
          <strong className={styles.warnText} data-testid="mvr-conflict-count">
            {' · '}
            {t('mvr.summaryConflicts', { count: summary.patchConflicts })}
          </strong>
        ) : null}
        {refreshing ? ` · ${t('mvr.refreshing')}` : ''}
      </p>

      {preview.warnings.length > 0 ? (
        <div className={styles.warnings} data-testid="mvr-warnings">
          <strong>{t('mvr.warnings', { count: preview.warnings.length })}</strong>
          <ul>
            {preview.warnings.slice(0, 10).map((warning, index) => (
              <li key={`${index}-${warning}`}>{warning}</li>
            ))}
          </ul>
          {preview.warnings.length > 10 ? (
            <p>{t('rig.andMore', { count: preview.warnings.length - 10 })}</p>
          ) : null}
        </div>
      ) : null}

      {rows.length > 0 ? (
        <div className={styles.tableWrap} tabIndex={0} aria-label={t('mvr.table.label')}>
          <table className={styles.table} data-testid="mvr-table">
            <thead>
              <tr>
                <th scope="col">{t('mvr.table.number')}</th>
                <th scope="col">{t('mvr.table.name')}</th>
                <th scope="col">{t('mvr.table.profile')}</th>
                <th scope="col">{t('mvr.table.mode')}</th>
                <th scope="col">{t('mvr.table.patch')}</th>
                <th scope="col">{t('mvr.table.position')}</th>
                <th scope="col">{t('mvr.table.action')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((fixture) => (
                <tr
                  key={fixture.uuid}
                  data-testid={`mvr-row-${fixture.number}`}
                  data-action={fixture.action}
                  data-conflict={fixture.conflict ? 'true' : undefined}
                  className={fixture.action === 'skip' ? styles.skipRow : undefined}
                >
                  <td className={styles.num}>{fixture.number}</td>
                  <td className={styles.nowrap}>
                    {fixture.name}
                    {fixture.layer ? <span className={styles.sub}>{fixture.layer}</span> : null}
                  </td>
                  <td>
                    <ProfileCell fixture={fixture} />
                  </td>
                  <td>
                    {fixture.mode.name ?? t('mvr.table.noMode')}
                    {fixture.mode.name && !fixture.mode.found ? (
                      <span className={styles.reason}>{t('mvr.table.modeMissing')}</span>
                    ) : null}
                  </td>
                  <td className={`${styles.nowrap} ${fixture.conflict ? styles.conflictCell : ''}`}>
                    {fixture.patch
                      ? formatAddress(fixture.patch.universe, fixture.patch.address)
                      : t('mvr.table.unpatched')}
                    {fixture.conflict ? (
                      <span
                        className={styles.conflict}
                        data-testid={`mvr-conflict-${fixture.number}`}
                      >
                        {fixture.conflict}
                      </span>
                    ) : null}
                  </td>
                  <td className={styles.num}>
                    {[fixture.position.x, fixture.position.y, fixture.position.z]
                      .map((n) => formatFixed(n, 1))
                      .join(', ')}
                  </td>
                  <td>{t(`mvr.action.${fixture.action}`)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className={styles.hint}>{t('mvr.table.empty')}</p>
      )}
      {preview.fixtures.length > MAX_ROWS ? (
        <p className={styles.hint}>
          {t('mvr.table.more', { count: preview.fixtures.length - MAX_ROWS })}
        </p>
      ) : null}

      {preview.geometry.length > 0 ? (
        <details className={styles.geometry} open={used.length > 0} data-testid="mvr-geometry">
          <summary>
            {t('mvr.geometry.title', { used: used.length, total: preview.geometry.length })}
          </summary>
          <ul>
            {preview.geometry.map((g) => (
              <li key={g.file} data-status={g.status}>
                <strong>{g.name}</strong>
                <span className={styles.sub}>
                  {g.file} · {t('mvr.geometry.instances', { count: g.instances })}
                </span>
                <span className={g.status === 'used' ? styles.okText : styles.reason}>
                  {g.status === 'used'
                    ? t('mvr.geometry.used')
                    : t('mvr.geometry.skipped', { reason: g.reason ?? '' })}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <p className={styles.hint}>{t('mvr.geometry.none')}</p>
      )}
    </div>
  );
}
