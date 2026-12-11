import type { ConnectionState } from '@beacon/client';
import { readOutputStatus } from '@beacon/core';
import type { OutputStatus } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import type { LayoutSaveState } from './layout-store.js';
import { formatFixed } from '../i18n/format.js';
import { useEngineStats } from '../api/live-sync.js';
import { useCan, useConnectionState, useLayoutLocked } from '../api/session.js';
import { outputHealth, summarizeEngine } from '../lib/engine-stats.js';
import { useOpenPanel } from '../panels/open-panel.js';
import { useOpenSettings } from '../settings/settings-host.js';
import styles from './workspace.module.css';

const CONNECTION_CLASS: Record<ConnectionState, string> = {
  open: styles.ok ?? '',
  connecting: styles.warn ?? '',
  reconnecting: styles.warn ?? '',
  closed: styles.bad ?? '',
};

/**
 * One configured output kind (USB, Art-Net, sACN): a dot that blinks while it is sending, its
 * name and, when it is measured, its frame rate. Idle and error are told in words as well as by
 * color. For a user who may configure outputs it opens the Output settings, for another who may
 * open panels the Output Monitor; for a user whose layout is locked it is just a readout.
 */
function OutputIndicator({
  status,
  open,
}: {
  status: OutputStatus;
  /** What a click does and how the tooltip says so; `null` for a plain readout. */
  open: { run: () => void; hint: string } | null;
}) {
  const { t } = useTranslation();
  const name = t(`status.outputs.kind.${status.kind}`);
  const rate =
    status.fps !== null ? t('status.outputs.fps', { fps: Math.round(status.fps) }) : null;
  const state = t(`status.outputs.state.${status.state}`);
  const label = status.state === 'sending' ? (rate ?? state) : state;
  const detail =
    status.state === 'error' && status.error
      ? t('status.outputs.detailError', { name, error: status.error })
      : status.state === 'sending' && status.fps !== null && status.pps !== null
        ? t('status.outputs.detailSending', {
            name,
            fps: Math.round(status.fps),
            pps: Math.round(status.pps),
          })
        : t('status.outputs.detailState', { name, state });
  const content = (
    <>
      <span className={styles.outputDot} data-state={status.state} aria-hidden="true" />
      <span className={styles.outputName}>{name}</span>
      <span className={styles.outputState} data-state={status.state}>
        {label}
      </span>
    </>
  );
  const common = {
    className: styles.outputIndicator,
    'data-testid': `output-${status.kind}`,
    'data-state': status.state,
    title: open ? `${detail} ${open.hint}` : detail,
    'aria-label': detail,
  };
  return open ? (
    <button type="button" {...common} onClick={open.run}>
      {content}
    </button>
  ) : (
    <span role="status" {...common}>
      {content}
    </span>
  );
}

/** Connection state, engine frame rate/jitter and the sending state of each output. */
export function StatusBar({
  layoutSaveState = 'idle',
  layoutName = null,
  layoutModified = false,
}: {
  layoutSaveState?: LayoutSaveState;
  /** The shared layout loaded on this computer, shown with a mark while it has unsaved changes. */
  layoutName?: string | null;
  layoutModified?: boolean;
}) {
  const { t } = useTranslation();
  const connection = useConnectionState();
  const stats = useEngineStats();
  const engine = summarizeEngine(stats);
  const health = outputHealth(engine);
  const healthClass = { ok: styles.ok, warn: styles.warn, off: styles.bad, unknown: '' }[health];
  const outputs = readOutputStatus(stats);
  const can = useCan();
  const layoutLocked = useLayoutLocked();
  const openSettings = useOpenSettings();
  const openPanel = useOpenPanel();
  const openOutputs = layoutLocked
    ? null
    : can('output.configure')
      ? {
          run: () => {
            openSettings('outputSettings');
          },
          hint: t('status.outputs.openSettings'),
        }
      : can('show.view')
        ? {
            run: () => {
              openPanel('outputMonitor');
            },
            hint: t('status.outputs.openMonitor'),
          }
        : null;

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
      {outputs.length > 0 ? (
        <span
          className={styles.statusItem}
          role="group"
          aria-label={t('status.outputs.group')}
          data-testid="output-status"
        >
          {outputs.map((status) => (
            <OutputIndicator key={status.kind} status={status} open={openOutputs} />
          ))}
        </span>
      ) : (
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
      )}
      {layoutName ? (
        <span
          className={`${styles.statusItem} ${layoutModified ? styles.warn : ''}`}
          role="status"
          data-testid="layout-name"
          data-modified={layoutModified ? 'true' : undefined}
        >
          {layoutModified
            ? t('layout.shared.flagModified', { name: layoutName })
            : t('layout.shared.flag', { name: layoutName })}
        </span>
      ) : null}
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
