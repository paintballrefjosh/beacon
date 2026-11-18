import type { ConnectionState } from '@beacon/client';
import { useTranslation } from 'react-i18next';
import type { LayoutSaveState } from './layout-store.js';
import { formatFixed } from '../i18n/format.js';
import { useEngineStats } from '../api/live-sync.js';
import { useConnectionState } from '../api/session.js';
import { outputHealth, summarizeEngine } from '../lib/engine-stats.js';
import styles from './workspace.module.css';

const CONNECTION_CLASS: Record<ConnectionState, string> = {
  open: styles.ok ?? '',
  connecting: styles.warn ?? '',
  reconnecting: styles.warn ?? '',
  closed: styles.bad ?? '',
};

/** Connection state, engine frame rate/jitter and output health. */
export function StatusBar({ layoutSaveState = 'idle' }: { layoutSaveState?: LayoutSaveState }) {
  const { t } = useTranslation();
  const connection = useConnectionState();
  const stats = useEngineStats();
  const engine = summarizeEngine(stats);
  const health = outputHealth(engine);
  const healthClass = { ok: styles.ok, warn: styles.warn, off: styles.bad, unknown: '' }[health];

  return (
    <footer className={styles.statusBar} role="contentinfo">
      <span className={styles.statusItem} role="status">
        <span className={`${styles.dot} ${CONNECTION_CLASS[connection]}`} aria-hidden="true" />
        {t(`status.connection.${connection}`)}
      </span>
      <span className={styles.statusItem} data-testid="engine-status">
        {engine ? (
          <>
            {engine.fps !== null ? t('status.fps', { fps: engine.fps }) : null}
            {engine.jitterMs !== null
              ? ` · ${t('status.jitter', { ms: formatFixed(engine.jitterMs, 1) })}`
              : null}
          </>
        ) : (
          t('status.engineUnknown')
        )}
      </span>
      <span className={styles.statusItem}>
        <span className={`${styles.dot} ${healthClass ?? ''}`} aria-hidden="true" />
        {t(`status.output.${health}`)}
        {engine && engine.outputs !== null
          ? ` · ${t('status.outputCount', { count: engine.outputs })}`
          : null}
        {engine && engine.sendErrors > 0
          ? ` · ${t('status.sendErrors', { count: engine.sendErrors })}`
          : null}
      </span>
      {layoutSaveState === 'offline' ? (
        <span
          className={`${styles.statusItem} ${styles.warn}`}
          role="status"
          data-testid="layout-offline"
        >
          {t('layout.saveOffline')}
        </span>
      ) : null}
      {engine?.startError ? (
        <span className={`${styles.statusItem} ${styles.bad}`} title={engine.startError}>
          {t('status.startError')}
        </span>
      ) : null}
    </footer>
  );
}
