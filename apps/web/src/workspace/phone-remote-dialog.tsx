import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CERTIFICATE_PATH, useAdminSettings, useTlsStatus } from '../api/admin.js';
import { useCan, useClient } from '../api/session.js';
import { queryKeys } from '../lib/changes.js';
import { copyText } from '../lib/clipboard.js';
import { lanAccessOn, remoteAddresses } from '../lib/remote-urls.js';
import type { PageLocation } from '../lib/remote-urls.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { QrCode } from '../ui/qr-code.js';
import { useToast } from '../ui/toast.js';
import { restoreMenuFocus } from './menu-focus.js';
import styles from './phone-remote-dialog.module.css';

function pageLocation(): PageLocation {
  const { protocol, hostname, port } = window.location;
  return { protocol, hostname, port };
}

export interface PhoneRemoteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the page was loaded from (tests). */
  page?: PageLocation;
}

/**
 * "Phone remote": the address of the remote (`/remote`) for every LAN address of this server,
 * each with a QR code to scan, and a hint when LAN access is off (SPEC §9.1: the Admin turns
 * it on explicitly). Interfaces and the network setting are Admin data; without them the
 * dialog still shows the address this browser used.
 */
export function PhoneRemoteDialog({ open, onOpenChange, page }: PhoneRemoteDialogProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useClient();
  const can = useCan();
  const location = page ?? pageLocation();
  const canInterfaces = open && can('output.configure');
  const canSettings = open && can('system.settings');
  const interfaces = useQuery({
    queryKey: queryKeys.interfaces,
    queryFn: () => client.outputInterfaces(),
    enabled: canInterfaces,
  });
  const settings = useAdminSettings(canSettings);
  const tls = useTlsStatus(open).data;
  const addresses = remoteAddresses(location, interfaces.data, tls?.active === true);
  const lan = lanAccessOn(settings.data ? settings.data['network.host'] : null);
  const [chosen, setChosen] = useState<string | null>(null);

  // What the QR code shows: the picked address, else the first LAN one, else this page's.
  const shown =
    addresses.lan.find((entry) => entry.url === chosen)?.url ??
    addresses.lan[0]?.url ??
    addresses.current;

  // The certificate comes from the same address as the remote that is shown.
  const certificate = tls?.active && tls.fingerprint ? new URL(CERTIFICATE_PATH, shown).href : null;

  const copy = async (url: string) => {
    const ok = await copyText(url);
    toast.push({
      kind: ok ? 'success' : 'warning',
      message: t(ok ? 'remote.share.copied' : 'remote.share.copyFailed'),
    });
  };

  // Off by the setting, or (when the setting is unknown) because the page is on loopback.
  const lanOff = lan === false || (lan === null && addresses.currentIsLoopback);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('remote.share.title')}
      onCloseAutoFocus={restoreMenuFocus}
      description={t('remote.share.intro')}
      footer={
        <Button size="touch" onClick={() => onOpenChange(false)}>
          {t('common.done')}
        </Button>
      }
    >
      <div className={styles.body}>
        {lanOff ? (
          <div className={styles.warn} role="status" data-testid="remote-lan-off">
            <strong>{t('remote.share.lanOff')}</strong>
            <span>
              {can('system.settings')
                ? t('remote.share.lanOffAdmin')
                : t('remote.share.lanOffOther')}
            </span>
          </div>
        ) : null}
        {addresses.currentIsLoopback && !lanOff ? (
          <p className={styles.note}>{t('remote.share.loopback', { host: location.hostname })}</p>
        ) : null}

        <div className={styles.qr}>
          <QrCode text={shown} label={t('remote.share.qrLabel', { url: shown })} size={220} />
        </div>

        {certificate ? (
          <p className={styles.note}>
            {t('remote.share.certificate')} <code>{certificate}</code>
          </p>
        ) : null}

        <div className={styles.list} role="list" aria-label={t('remote.share.addresses')}>
          {addresses.lan.map((entry) => (
            <div key={entry.url} className={styles.row} role="listitem">
              <button
                type="button"
                className={styles.address}
                aria-pressed={entry.url === shown}
                onClick={() => setChosen(entry.url)}
              >
                <span className={styles.nic}>{entry.name}</span>
                <code>{entry.url}</code>
              </button>
              <Button
                aria-label={`${t('remote.share.copy')} ${entry.url}`}
                onClick={() => void copy(entry.url)}
              >
                {t('remote.share.copy')}
              </Button>
            </div>
          ))}
          {addresses.lan.length === 0 && canInterfaces && interfaces.isSuccess ? (
            <p className={styles.note}>{t('remote.share.noAddresses')}</p>
          ) : null}
          <div className={styles.row} role="listitem">
            <div className={styles.address} data-static="true">
              <span className={styles.nic}>{t('remote.share.thisBrowser')}</span>
              <code>{addresses.current}</code>
            </div>
            <Button
              aria-label={`${t('remote.share.copy')} ${addresses.current}`}
              onClick={() => void copy(addresses.current)}
            >
              {t('remote.share.copy')}
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
