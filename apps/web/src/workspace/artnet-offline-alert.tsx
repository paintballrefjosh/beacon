import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useArtnetDevices } from '../api/artnet.js';
import { deviceLabel } from '../lib/artnet.js';
import { artnetRequests } from './artnet-request.js';
import styles from './artnet-offline-alert.module.css';

/**
 * Calls attention to the status bar when a mapped Art-Net node drops offline (SPEC §8.1.1): a red
 * pop-up above the Art-Net item names the node (its name in Beacon, if it has one) and stays until
 * the user clicks it (which opens the Art-Net devices window) or its X. Only a node seen online
 * and then lost raises it, so the nodes that have not answered yet after the server started do
 * not. Needs `output.configure`: the device list is not sent to anyone else.
 */
export function ArtnetOfflineAlert({
  anchor,
  canOpen,
}: {
  anchor: RefObject<HTMLElement | null>;
  /** Clicking also opens the Art-Net devices window. */
  canOpen: boolean;
}) {
  const { t } = useTranslation();
  const devices = useArtnetDevices();
  const online = useRef<Map<string, boolean> | null>(null);
  /** Device id to the name it was shown under when it dropped. */
  const [dropped, setDropped] = useState<ReadonlyMap<string, string>>(new Map());
  const [place, setPlace] = useState<{ left: number; bottom: number } | null>(null);

  useEffect(() => {
    const snapshot = devices.data;
    if (!snapshot) return;
    const before = online.current;
    online.current = new Map(snapshot.devices.filter((d) => d.mapped).map((d) => [d.id, d.online]));
    if (!before) return;
    const lost = snapshot.devices.filter((d) => d.mapped && !d.online && before.get(d.id) === true);
    if (lost.length === 0) return;
    setDropped((current) => {
      const next = new Map(current);
      for (const device of lost) next.set(device.id, deviceLabel(device));
      return next;
    });
  }, [devices.data]);

  const showing = dropped.size > 0;
  useLayoutEffect(() => {
    if (!showing) return;
    const measure = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      setPlace({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 320)),
        bottom: Math.max(0, window.innerHeight - rect.top + 10),
      });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [showing, anchor]);

  if (!showing || !place) return null;
  const names = [...dropped.values()];
  const dismiss = () => setDropped(new Map());
  const message = t('status.artnet.offlineAlert', { count: names.length, names: names.join(', ') });
  return createPortal(
    <div
      className={styles.alert}
      role="alert"
      style={{ left: place.left, bottom: place.bottom }}
      data-testid="artnet-offline-alert"
    >
      <button
        type="button"
        className={styles.body}
        title={canOpen ? t('status.artnet.offlineAlertOpen') : undefined}
        data-testid="artnet-offline-alert-open"
        onClick={() => {
          dismiss();
          if (canOpen) artnetRequests.request();
        }}
      >
        {message}
      </button>
      <button
        type="button"
        className={styles.close}
        aria-label={t('status.artnet.offlineAlertDismiss')}
        data-testid="artnet-offline-alert-close"
        onClick={dismiss}
      >
        ×
      </button>
    </div>,
    document.body,
  );
}
