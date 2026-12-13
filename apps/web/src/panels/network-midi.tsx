import { defineCommand, networkMidiPeerSchema } from '@beacon/core';
import type { NetworkMidiAllowedPeer } from '@beacon/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { useAdminSettings } from '../api/admin.js';
import { useCan } from '../api/session.js';
import { surfaceKeys, useSurfacePorts } from '../api/surfaces.js';
import type { SurfacePorts } from '../api/surfaces-contract.js';
import { useCommand } from '../api/use-command.js';
import { queryKeys } from '../lib/changes.js';
import { defineSection } from '../settings/section-definition.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { LinkIcon } from '../ui/m8-icons.js';
import panel from '../ui/panel.module.css';
import styles from './surfaces.module.css';

/** `settings.update` with just the Network MIDI keys (SPEC §12.1). */
export const networkMidiSettingsUpdate = defineCommand({
  category: 'admin',
  name: 'settings.update',
  title: 'Update settings',
  description: 'Change the Network MIDI (RTP-MIDI) session: on or off, its port and name.',
  permission: 'system.settings',
  undoable: false,
  input: z.object({
    'midi.network.enabled': z.boolean().optional(),
    'midi.network.port': z.number().int().optional(),
    'midi.network.name': z.string().optional(),
    'midi.network.allowed': z.array(networkMidiPeerSchema).optional(),
  }),
  output: z.looseObject({}),
});

export const NETWORK_MIDI_PORT_RANGE = { min: 1024, max: 65534 } as const;

/**
 * Network MIDI (Setup > Network MIDI): other computers (ProPresenter, a Mac's Network MIDI, rtpMIDI
 * on Windows) connect to this session and become MIDI ports a console can use. Admins turn it
 * on and name it; everyone sees whether it listens and who is connected.
 */
export function NetworkMidiSection() {
  const { t } = useTranslation();
  const allowed = useCan()('system.settings');
  const settings = useAdminSettings(allowed);
  const ports = useSurfacePorts();
  const update = useCommand(networkMidiSettingsUpdate, {
    invalidate: [queryKeys.adminSettings, queryKeys.settings, surfaceKeys.ports],
  });

  const status = ports.data?.networkMidi;
  const data: Record<string, unknown> = settings.data ?? {};
  const enabled = (data['midi.network.enabled'] ?? status?.enabled) === true;
  const nameSetting = data['midi.network.name'];
  const savedName = typeof nameSetting === 'string' ? nameSetting : (status?.name ?? 'Beacon');
  const savedPort = Number(data['midi.network.port'] ?? status?.port ?? 5004);
  const allowedPeers =
    z.array(networkMidiPeerSchema).safeParse(data['midi.network.allowed']).data ?? [];
  const [name, setName] = useState(savedName);
  const [port, setPort] = useState(String(savedPort));
  useEffect(() => setName(savedName), [savedName]);
  useEffect(() => setPort(String(savedPort)), [savedPort]);

  if (!status && !allowed) return null;
  const portNumber = Number(port);
  const portValid =
    Number.isInteger(portNumber) &&
    portNumber >= NETWORK_MIDI_PORT_RANGE.min &&
    portNumber <= NETWORK_MIDI_PORT_RANGE.max;
  const nameValid = name.trim() !== '' && name.trim().length <= 40;
  const dirty = name.trim() !== savedName || portNumber !== savedPort;
  const addresses = ports.data?.osc.addresses ?? [];
  // Another program (the computer's own network MIDI, rtpMIDI, ...) holds the port: turning
  // this on would fail, so the switch waits until the port is free or changed.
  const portTaken = !enabled && status?.portInUse === true;

  return (
    <section className={panel.section} aria-labelledby="network-midi" data-testid="network-midi">
      <h3 id="network-midi" className={panel.sectionTitle}>
        {t('surfaces.networkMidi.title')}
      </h3>
      <p className={styles.note}>{t('surfaces.networkMidi.explain')}</p>
      <p className={styles.note}>{t('surfaces.networkMidi.alternative')}</p>
      {allowed ? (
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={enabled}
            disabled={update.isPending || settings.isPending || portTaken}
            aria-describedby={portTaken ? 'network-midi-port-taken' : undefined}
            onChange={(event) => update.mutate({ 'midi.network.enabled': event.target.checked })}
          />
          {t('surfaces.networkMidi.enable')}
        </label>
      ) : null}
      {portTaken ? (
        <p
          id="network-midi-port-taken"
          role="status"
          className={styles.warning}
          data-testid="network-midi-port-taken"
        >
          {t('surfaces.networkMidi.portTaken', { port: status.port, next: status.port + 1 })}
        </p>
      ) : null}
      {allowed && (enabled || portTaken) ? (
        <form
          className={styles.row}
          onSubmit={(event) => {
            event.preventDefault();
            if (!portValid || !nameValid || !dirty) return;
            update.mutate({ 'midi.network.name': name.trim(), 'midi.network.port': portNumber });
          }}
        >
          <label className={controls.field}>
            <span>{t('surfaces.networkMidi.name')}</span>
            <input
              className={controls.input}
              value={name}
              maxLength={40}
              aria-invalid={!nameValid}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className={controls.field}>
            <span>{t('surfaces.networkMidi.port')}</span>
            <input
              className={controls.input}
              inputMode="numeric"
              value={port}
              aria-invalid={!portValid}
              onChange={(event) => setPort(event.target.value)}
            />
          </label>
          <Button type="submit" disabled={!dirty || !portValid || !nameValid || update.isPending}>
            {t('common.save')}
          </Button>
        </form>
      ) : null}
      {status?.enabled ? (
        <NetworkMidiStatusView
          status={status}
          addresses={addresses}
          {...(allowed && settings.data
            ? {
                access: {
                  list: allowedPeers,
                  busy: update.isPending,
                  onChange: (list) => update.mutate({ 'midi.network.allowed': list }),
                },
              }
            : {})}
        />
      ) : null}
    </section>
  );
}

function NetworkMidiStatusView({
  status,
  addresses,
  access,
}: {
  status: NonNullable<SurfacePorts['networkMidi']>;
  addresses: readonly string[];
  /** Admins decide which computers may connect. */
  access?: {
    list: NetworkMidiAllowedPeer[];
    busy: boolean;
    onChange: (list: NetworkMidiAllowedPeer[]) => void;
  };
}) {
  const { t } = useTranslation();
  if (!status.listening) {
    return (
      <p role="alert" className={styles.errorText} data-testid="network-midi-error">
        {t('surfaces.networkMidi.notListening', { port: status.port })}
        {status.error ? ` (${status.error})` : ''}
      </p>
    );
  }
  return (
    <div data-testid="network-midi-status">
      <p className={styles.note}>
        {addresses.length > 0
          ? t('surfaces.networkMidi.connectTo', {
              name: status.name,
              where: addresses.map((address) => `${address}:${status.port}`).join(', '),
            })
          : t('surfaces.networkMidi.localOnly', { name: status.name, port: status.port })}
      </p>
      {status.peers.length === 0 ? (
        <p className={styles.note}>{t('surfaces.networkMidi.noPeers')}</p>
      ) : (
        <ul className={styles.list} aria-label={t('surfaces.networkMidi.peers')}>
          {status.peers.map((peer) => (
            <li key={peer.portName} className={styles.row}>
              <strong>{peer.name}</strong>
              <span className={styles.note}>{peer.address}</span>
            </li>
          ))}
        </ul>
      )}
      {status.waiting.length > 0 ? (
        <section aria-labelledby="network-midi-waiting" data-testid="network-midi-waiting">
          <h4 id="network-midi-waiting">{t('surfaces.networkMidi.waiting')}</h4>
          <p className={styles.note}>
            {access ? t('surfaces.networkMidi.waitingHint') : t('surfaces.networkMidi.waitingAsk')}
          </p>
          <ul className={styles.list} aria-labelledby="network-midi-waiting">
            {status.waiting.map((peer) => (
              <li key={`${peer.address} ${peer.name}`} className={styles.row}>
                <strong>{peer.name}</strong>
                <span className={styles.note}>{peer.address}</span>
                {access ? (
                  <Button
                    disabled={access.busy}
                    aria-label={t('surfaces.networkMidi.allowPeer', peer)}
                    onClick={() => access.onChange([...access.list, peer])}
                  >
                    {t('surfaces.networkMidi.allow')}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {access && access.list.length > 0 ? (
        <section aria-labelledby="network-midi-allowed" data-testid="network-midi-allowed">
          <h4 id="network-midi-allowed">{t('surfaces.networkMidi.allowed')}</h4>
          <p className={styles.note}>{t('surfaces.networkMidi.allowedHint')}</p>
          <ul className={styles.list} aria-labelledby="network-midi-allowed">
            {access.list.map((peer) => (
              <li key={`${peer.address} ${peer.name}`} className={styles.row}>
                <strong>{peer.name}</strong>
                <span className={styles.note}>{peer.address}</span>
                <Button
                  disabled={access.busy}
                  aria-label={t('surfaces.networkMidi.removePeer', peer)}
                  onClick={() => access.onChange(access.list.filter((other) => other !== peer))}
                >
                  {t('surfaces.networkMidi.remove')}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** The Settings window screen (Setup group). */
function NetworkMidiScreen() {
  return (
    <div className={panel.root}>
      <NetworkMidiSection />
    </div>
  );
}

export const networkMidiSection = defineSection({
  group: 'setup',
  id: 'networkMidi',
  titleKey: 'surfaces.networkMidi.sectionTitle',
  descriptionKey: 'surfaces.networkMidi.sectionDescription',
  icon: LinkIcon,
  component: NetworkMidiScreen,
  permission: 'system.settings',
});
