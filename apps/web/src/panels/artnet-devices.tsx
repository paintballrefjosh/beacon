import type {
  ArtnetAssign,
  ArtnetDeviceView,
  ArtnetFix,
  ArtnetFlag,
  ArtnetPortView,
} from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useArtnetAssign,
  useArtnetDevices,
  useArtnetForget,
  useArtnetPoll,
} from '../api/artnet.js';
import { useCan } from '../api/session.js';
import {
  ageSeconds,
  deviceLabel,
  estaInitials,
  flagsOfPort,
  hexCode,
  portsMovedWith,
  styleKey,
} from '../lib/artnet.js';
import type { T } from '../i18n/index.js';
import { errorMessage } from '../lib/errors.js';
import { useOpenSettings } from '../settings/settings-host.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { ErrorBanner, Field } from '../ui/field.js';
import { GridIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import styles from './artnet-devices.module.css';
import { definePanel } from './panel-definition.js';

/** Re-render every `ms` so "last seen" keeps counting between snapshots. */
function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

/** A change to a device the operator must confirm. */
interface ProgramRequest {
  device: ArtnetDeviceView;
  port: ArtnetPortView;
  portAddress: number;
  universe: number;
  /** Also have Beacon send the universe to the node by unicast once it is set. */
  alsoSend: boolean;
}

// ---- the confirmation of an ArtAddress ------------------------------------------------------

function ConfirmProgramDialog(props: {
  request: ProgramRequest | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (request: ProgramRequest) => void;
}) {
  const { request, busy, onClose, onConfirm } = props;
  const { t } = useTranslation();
  const moved = request ? portsMovedWith(request.device, request.port, request.portAddress) : [];
  return (
    <Modal
      open={request !== null}
      onOpenChange={(next) => !next && onClose()}
      title={t('artnet.confirm.title', { name: request ? deviceLabel(request.device) : '' })}
      footer={
        <>
          <Button size="touch" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="danger"
            disabled={busy || !request}
            data-testid="artnet-confirm-program"
            onClick={() => request && onConfirm(request)}
          >
            {t('artnet.confirm.button')}
          </Button>
        </>
      }
    >
      {request ? (
        <div className={styles.dialogBody}>
          <p>
            {t('artnet.confirm.change', {
              port: request.port.number,
              ip: request.device.ip,
              from: request.port.universe,
              to: request.universe,
            })}
          </p>
          <p className={styles.warning} role="note">
            {t('artnet.confirm.warning')}
          </p>
          {moved.length > 0 ? (
            <p className={styles.warning} role="note">
              {t('artnet.confirm.moves', { ports: moved.join(', ') })}
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}

// ---- assigning a universe to a port ---------------------------------------------------------

function AssignDialog(props: {
  target: { device: ArtnetDeviceView; port: ArtnetPortView } | null;
  busy: boolean;
  onClose: () => void;
  onBeacon: (assign: Extract<ArtnetAssign, { mode: 'beacon' }>) => void;
  onNode: (request: ProgramRequest) => void;
}) {
  const { target, busy, onClose, onBeacon, onNode } = props;
  const { t } = useTranslation();
  return (
    <Modal
      open={target !== null}
      onOpenChange={(next) => !next && onClose()}
      title={t('artnet.assign.title', {
        port: target?.port.number ?? 0,
        name: target ? deviceLabel(target.device) : '',
      })}
      description={t('artnet.assign.intro')}
    >
      {target ? (
        <AssignForm
          key={`${target.device.id}-${target.port.number}`}
          {...target}
          busy={busy}
          onClose={onClose}
          onBeacon={onBeacon}
          onNode={onNode}
        />
      ) : null}
    </Modal>
  );
}

function AssignForm(props: {
  device: ArtnetDeviceView;
  port: ArtnetPortView;
  busy: boolean;
  onClose: () => void;
  onBeacon: (assign: Extract<ArtnetAssign, { mode: 'beacon' }>) => void;
  onNode: (request: ProgramRequest) => void;
}) {
  const { device, port, busy, onClose, onBeacon, onNode } = props;
  const { t } = useTranslation();
  const [text, setText] = useState(String(port.feeds[0]?.universe ?? port.universe));
  const [method, setMethod] = useState<'beacon' | 'node'>('beacon');
  const [alsoSend, setAlsoSend] = useState(true);
  const universe = text.trim() === '' ? Number.NaN : Number(text);
  const valid = Number.isInteger(universe) && universe >= 1 && universe <= 32768;
  const canProgram = device.remoteConfig === 'network' && device.online;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    if (method === 'beacon') {
      onBeacon({
        mode: 'beacon',
        universe,
        address: device.ip,
        // The port keeps its address on the device; Beacon sends the universe as that address.
        ...(port.portAddress !== universe - 1 ? { portAddress: port.portAddress } : {}),
      });
    } else {
      onNode({ device, port, portAddress: universe - 1, universe, alsoSend });
    }
  };
  return (
    <form onSubmit={submit} noValidate className={styles.dialogBody}>
      <Field
        label={t('artnet.assign.universe')}
        error={valid ? undefined : t('artnet.assign.invalid')}
      >
        <input
          className={controls.input}
          type="number"
          min={1}
          max={32768}
          value={text}
          autoFocus
          onChange={(event) => setText(event.target.value)}
        />
      </Field>
      <fieldset className={styles.methods}>
        <legend className="sr-only">{t('artnet.assign.method')}</legend>
        <label className={styles.method} data-selected={method === 'beacon'}>
          <input
            type="radio"
            name="artnet-method"
            checked={method === 'beacon'}
            onChange={() => setMethod('beacon')}
          />
          <span>
            <strong>{t('artnet.assign.beacon.title')}</strong>
            <span className={styles.note}>
              {t('artnet.assign.beacon.text', {
                universe: valid ? universe : '?',
                ip: device.ip,
                address: port.address,
              })}
            </span>
          </span>
        </label>
        <label
          className={styles.method}
          data-selected={method === 'node'}
          data-disabled={!canProgram}
        >
          <input
            type="radio"
            name="artnet-method"
            checked={method === 'node'}
            disabled={!canProgram}
            onChange={() => setMethod('node')}
          />
          <span>
            <strong>{t('artnet.assign.node.title')}</strong>
            <span className={styles.note}>
              {canProgram
                ? t('artnet.assign.node.text', {
                    port: port.number,
                    universe: valid ? universe : '?',
                  })
                : t(
                    !device.online
                      ? 'artnet.assign.node.offline'
                      : device.remoteConfig === 'panel'
                        ? 'artnet.assign.node.panel'
                        : 'artnet.assign.node.unknown',
                  )}
            </span>
          </span>
        </label>
      </fieldset>
      {method === 'node' && canProgram ? (
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={alsoSend}
            onChange={(event) => setAlsoSend(event.target.checked)}
          />
          {t('artnet.assign.alsoSend', { universe: valid ? universe : '?' })}
        </label>
      ) : null}
      <div className={styles.row}>
        <span className={styles.grow} />
        <Button size="touch" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button
          size="touch"
          variant={method === 'node' ? 'danger' : 'primary'}
          type="submit"
          disabled={busy || !valid}
          data-testid="artnet-assign-submit"
        >
          {method === 'node' ? t('artnet.assign.continue') : t('artnet.assign.apply')}
        </Button>
      </div>
    </form>
  );
}

// ---- flags ----------------------------------------------------------------------------------

function fixLabel(t: T, fix: ArtnetFix, flag: ArtnetFlag) {
  switch (fix.kind) {
    case 'beacon-send':
      return fix.portAddress === undefined
        ? t('artnet.fix.beaconSend', { universe: fix.universe })
        : t('artnet.fix.beaconSendAs', {
            universe: fix.universe,
            address: `${(fix.portAddress >> 8) & 0x7f}:${(fix.portAddress >> 4) & 0xf}:${fix.portAddress & 0xf}`,
          });
    case 'node-program':
      return t('artnet.fix.nodeProgram', { port: fix.port, universe: fix.universe });
    case 'beacon-remove':
      return fix.universe === undefined
        ? t('artnet.fix.beaconRemoveAll', { ip: fix.address })
        : t('artnet.fix.beaconRemove', { universe: fix.universe, ip: flag.address ?? fix.address });
  }
}

function FlagItem(props: {
  flag: ArtnetFlag;
  busy: boolean;
  onFix: (fix: ArtnetFix) => void;
  onForget: ((deviceId: string) => void) | null;
}) {
  const { flag, busy, onFix, onForget } = props;
  const { t } = useTranslation();
  return (
    <li
      className={styles.flag}
      data-severity={flag.severity}
      data-kind={flag.kind}
      data-testid={`artnet-flag-${flag.id}`}
    >
      <span className={styles.flagIcon} aria-hidden="true">
        {flag.severity === 'warning' ? '!' : 'i'}
      </span>
      <div className={styles.flagBody}>
        <span className={styles.flagMessage}>
          <span className="sr-only">{t(`artnet.severity.${flag.severity}`)}: </span>
          {flag.message}
        </span>
        {flag.hint ? <span className={styles.note}>{flag.hint}</span> : null}
        {flag.fixes.length > 0 || (flag.deviceId && onForget && flag.kind === 'node-offline') ? (
          <div className={styles.fixes}>
            {flag.fixes.map((fix, index) => (
              <Button
                key={index}
                disabled={busy}
                variant={fix.kind === 'node-program' ? 'default' : 'primary'}
                data-testid={`artnet-fix-${fix.kind}`}
                onClick={() => onFix(fix)}
              >
                {fixLabel(t, fix, flag)}
              </Button>
            ))}
            {flag.deviceId && onForget && flag.kind === 'node-offline' ? (
              <Button variant="ghost" onClick={() => onForget(flag.deviceId as string)}>
                {t('artnet.forget')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </li>
  );
}

// ---- devices --------------------------------------------------------------------------------

function PortRow(props: {
  device: ArtnetDeviceView;
  port: ArtnetPortView;
  flagged: boolean;
  canAssign: boolean;
  onAssign: () => void;
}) {
  const { device, port, flagged, canAssign, onAssign } = props;
  const { t } = useTranslation();
  const output = port.direction === 'output';
  const fed = port.feeds.length > 0;
  const state = !output || port.sacn || !device.online ? 'muted' : fed ? 'ok' : 'warn';
  return (
    <li
      className={styles.port}
      data-state={state}
      data-flagged={flagged}
      data-testid={`artnet-port-${device.id}-${port.number}-${port.direction}`}
    >
      <span className={styles.portNumber} aria-label={t('artnet.port.number', { n: port.number })}>
        {port.number}
      </span>
      <span className={styles.portDirection}>
        {output ? t('artnet.port.out') : t('artnet.port.in')}
      </span>
      <span className={styles.portUniverse}>
        <span data-testid="artnet-port-universe">
          {t('artnet.port.universe', { universe: port.universe })}
        </span>
        <span className={styles.mono}>{port.address}</span>
      </span>
      <span className={styles.portBeacon} data-testid="artnet-port-beacon">
        {output
          ? port.sacn
            ? t('artnet.port.sacn')
            : fed
              ? port.feeds
                  .map((feed) =>
                    t('artnet.port.fed', {
                      universe: feed.universe,
                      via: t(`artnet.via.${feed.via}`),
                    }),
                  )
                  .join(', ')
              : t('artnet.port.notFed')
          : t('artnet.port.input')}
      </span>
      {output && !port.sacn ? (
        <span className={styles.portFlags}>
          {port.shortCircuit ? (
            <span className={`${controls.badge} ${styles.badBadge}`}>
              {t('artnet.port.shortCircuit')}
            </span>
          ) : null}
          {port.merging ? (
            <span className={controls.badge}>{t(`artnet.port.merge.${port.mergeMode}`)}</span>
          ) : null}
        </span>
      ) : null}
      {canAssign && output && !port.sacn ? (
        <Button
          className={styles.portAction}
          aria-label={t('artnet.assign.open', { port: port.number, name: deviceLabel(device) })}
          onClick={onAssign}
        >
          {t('artnet.assign.button')}
        </Button>
      ) : null}
    </li>
  );
}

function Facts({ device }: { device: ArtnetDeviceView }) {
  const { t } = useTranslation();
  const initials = estaInitials(device.estaManufacturer);
  const rows: [string, string][] = [
    [t('artnet.facts.mac'), device.mac],
    [t('artnet.facts.firmware'), device.firmware],
    [
      t('artnet.facts.manufacturer'),
      device.manufacturer ??
        `${hexCode(device.estaManufacturer)}${initials ? ` (${initials})` : ''}`,
    ],
    [t('artnet.facts.oem'), hexCode(device.oem)],
    [t('artnet.facts.style'), t(styleKey(device.style))],
    [t('artnet.facts.bind'), device.bindIndexes.join(', ') || '—'],
    [t('artnet.facts.remote'), t(`artnet.remote.${device.remoteConfig}`)],
  ];
  const features = [
    device.rdmCapable ? t('artnet.facts.rdm') : null,
    device.webConfig ? t('artnet.facts.web') : null,
    device.dhcp ? t('artnet.facts.dhcp') : null,
  ].filter(Boolean);
  return (
    <div className={styles.details}>
      <dl className={styles.facts}>
        {rows.map(([name, value]) => (
          <div key={name} className={styles.fact}>
            <dt>{name}</dt>
            <dd className={styles.mono}>{value}</dd>
          </div>
        ))}
        {features.length > 0 ? (
          <div className={styles.fact}>
            <dt>{t('artnet.facts.features')}</dt>
            <dd>{features.join(', ')}</dd>
          </div>
        ) : null}
        {device.longName && device.longName !== device.shortName ? (
          <div className={styles.fact}>
            <dt>{t('artnet.facts.longName')}</dt>
            <dd>{device.longName}</dd>
          </div>
        ) : null}
        {device.nodeReport ? (
          <div className={styles.fact}>
            <dt>{t('artnet.facts.report')}</dt>
            <dd className={styles.mono}>{device.nodeReport}</dd>
          </div>
        ) : null}
      </dl>
    </div>
  );
}

function DeviceCard(props: {
  device: ArtnetDeviceView;
  flags: readonly ArtnetFlag[];
  seen: number;
  canAssign: boolean;
  open: boolean;
  onToggle: () => void;
  onAssign: (port: ArtnetPortView) => void;
  onForget: (deviceId: string) => void;
}) {
  const { device, flags, seen, canAssign, open, onToggle, onAssign, onForget } = props;
  const { t } = useTranslation();
  const mine = flags.filter((flag) => flag.deviceId === device.id);
  return (
    <section
      className={styles.card}
      data-online={device.online}
      data-flagged={mine.some((flag) => flag.severity === 'warning')}
      aria-label={deviceLabel(device)}
      data-testid={`artnet-device-${device.id}`}
    >
      <header className={styles.cardHeader}>
        <span
          className={styles.dot}
          data-online={device.online}
          role="img"
          aria-label={device.online ? t('artnet.online') : t('artnet.offline')}
        />
        <h3 className={styles.name}>{deviceLabel(device)}</h3>
        <span className={styles.mono}>{device.ip}</span>
        {device.manufacturer ? <span className={controls.badge}>{device.manufacturer}</span> : null}
        {device.style !== 'node' ? (
          <span className={controls.badge}>{t(styleKey(device.style))}</span>
        ) : null}
        {device.configuredInBeacon ? (
          <span className={`${controls.badge} ${controls.badgeAccent}`}>
            {t('artnet.inBeacon')}
          </span>
        ) : null}
        <span className={styles.grow} />
        <span className={styles.seen} data-testid="artnet-seen">
          {device.online
            ? t('artnet.lastSeen', { seconds: seen })
            : t('artnet.offlineSince', { seconds: seen, count: device.missedPolls })}
        </span>
        <Button
          aria-expanded={open}
          aria-label={t('artnet.details', { name: deviceLabel(device) })}
          onClick={onToggle}
        >
          {open ? t('artnet.hideDetails') : t('artnet.showDetails')}
        </Button>
      </header>
      {device.ports.length > 0 ? (
        <ul className={styles.ports} aria-label={t('artnet.ports', { name: deviceLabel(device) })}>
          {device.ports.map((port) => (
            <PortRow
              key={`${port.direction}-${port.number}`}
              device={device}
              port={port}
              flagged={flagsOfPort(flags, device, port).length > 0}
              canAssign={canAssign}
              onAssign={() => onAssign(port)}
            />
          ))}
        </ul>
      ) : (
        <p className={styles.note}>{t('artnet.noPorts')}</p>
      )}
      {open ? <Facts device={device} /> : null}
      {!device.online ? (
        <div className={styles.fixes}>
          <Button variant="ghost" onClick={() => onForget(device.id)}>
            {t('artnet.forget')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

// ---- the panel ------------------------------------------------------------------------------

function ArtnetDevicesPanel() {
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const openSettings = useOpenSettings();
  const devices = useArtnetDevices();
  const poll = useArtnetPoll();
  const assign = useArtnetAssign();
  const forget = useArtnetForget();
  const now = useNow();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [assignFor, setAssignFor] = useState<{
    device: ArtnetDeviceView;
    port: ArtnetPortView;
  } | null>(null);
  const [confirm, setConfirm] = useState<ProgramRequest | null>(null);

  const snapshot = devices.data;
  const canAssign = can('output.configure');
  const busy = assign.isPending;
  const fail = (error: unknown) => toast.push({ kind: 'error', message: errorMessage(t, error) });

  const sendBeacon = (body: Extract<ArtnetAssign, { mode: 'beacon' | 'beacon-remove' }>) =>
    assign.mutate(body, {
      onSuccess: () => {
        setAssignFor(null);
        toast.push({
          kind: 'success',
          message:
            body.mode === 'beacon'
              ? t('artnet.toast.beacon', { universe: body.universe, ip: body.address })
              : t('artnet.toast.removed', { ip: body.address }),
        });
      },
      onError: fail,
    });

  const program = (request: ProgramRequest) =>
    assign.mutate(
      {
        mode: 'node',
        deviceId: request.device.id,
        bindIndex: request.port.bindIndex,
        slot: request.port.slot,
        portAddress: request.portAddress,
        confirm: true,
      },
      {
        onSuccess: (result) => {
          setConfirm(null);
          setAssignFor(null);
          const name = deviceLabel(request.device);
          toast.push(
            result.verified
              ? {
                  kind: 'success',
                  message: t('artnet.toast.nodeSet', {
                    port: request.port.number,
                    name,
                    universe: request.universe,
                  }),
                }
              : { kind: 'warning', message: t('artnet.toast.nodeIgnored', { name }) },
          );
          if (result.verified && request.alsoSend) {
            sendBeacon({ mode: 'beacon', universe: request.universe, address: request.device.ip });
          }
        },
        onError: (error) => {
          setConfirm(null);
          fail(error);
        },
      },
    );

  const runFix = (fix: ArtnetFix) => {
    if (!snapshot) return;
    switch (fix.kind) {
      case 'beacon-send':
        sendBeacon({
          mode: 'beacon',
          universe: fix.universe,
          address: fix.address,
          ...(fix.portAddress !== undefined ? { portAddress: fix.portAddress } : {}),
        });
        return;
      case 'beacon-remove':
        sendBeacon({
          mode: 'beacon-remove',
          address: fix.address,
          ...(fix.universe !== undefined ? { universe: fix.universe } : {}),
        });
        return;
      case 'node-program': {
        const device = snapshot.devices.find((candidate) => candidate.id === fix.deviceId);
        const port = device?.ports.find(
          (candidate) =>
            candidate.direction === 'output' &&
            candidate.bindIndex === fix.bindIndex &&
            candidate.slot === fix.slot,
        );
        if (device && port) {
          setConfirm({
            device,
            port,
            portAddress: fix.portAddress,
            universe: fix.universe,
            alsoSend: false,
          });
        }
        return;
      }
    }
  };

  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const onlineCount = snapshot?.devices.filter((device) => device.online).length ?? 0;
  const flags = snapshot?.flags ?? [];
  const forgetDevice = canAssign ? (id: string) => forget.mutate(id, { onError: fail }) : null;
  // A flag with no device (an address nothing answers at) is listed with the rest.
  return (
    <div className={panel.root} data-testid="artnet-panel">
      <div className={panel.toolbar}>
        <Button
          variant="primary"
          disabled={poll.isPending}
          data-testid="artnet-poll"
          onClick={() => poll.mutate(undefined, { onError: fail })}
        >
          {poll.isPending ? t('artnet.polling') : t('artnet.pollNow')}
        </Button>
        {can('output.configure') ? (
          <Button variant="ghost" onClick={() => openSettings('outputSettings')}>
            {t('artnet.outputSettings')}
          </Button>
        ) : null}
        <span className={panel.spacer} />
        {snapshot ? (
          <span className={styles.summary} data-testid="artnet-summary">
            {t('artnet.summary', { online: onlineCount, total: snapshot.devices.length })}
            {' · '}
            {snapshot.polling
              ? t('artnet.every', {
                  seconds: Math.round(snapshot.pollIntervalMs / 1000),
                  targets: snapshot.targets.join(', '),
                })
              : t('artnet.notPolling')}
          </span>
        ) : null}
      </div>

      {snapshot?.error ? <ErrorBanner title={snapshot.error} /> : null}
      {devices.isError ? <ErrorBanner title={errorMessage(t, devices.error)} /> : null}
      {devices.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}

      {flags.length > 0 ? (
        <section aria-labelledby="artnet-attention" className={styles.attention}>
          <h2 id="artnet-attention" className={panel.sectionTitle}>
            {t('artnet.attention', { count: flags.length })}
          </h2>
          <ul className={styles.flags}>
            {flags.map((flag) => (
              <FlagItem
                key={flag.id}
                flag={flag}
                busy={busy || !canAssign}
                onFix={runFix}
                onForget={forgetDevice}
              />
            ))}
          </ul>
        </section>
      ) : snapshot && snapshot.devices.length > 0 ? (
        <p className={styles.allGood} role="status" data-testid="artnet-all-good">
          {t('artnet.allGood')}
        </p>
      ) : null}

      {snapshot && snapshot.missing.length > 0 ? (
        <section aria-labelledby="artnet-missing" className={panel.section}>
          <h2 id="artnet-missing" className={panel.sectionTitle}>
            {t('artnet.missingTitle')}
          </h2>
          <ul className={styles.missing}>
            {snapshot.missing.map((entry) => (
              <li key={entry.address} className={styles.mono}>
                {t('artnet.missingItem', {
                  address: entry.address,
                  universes: entry.universes.join(', '),
                })}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {snapshot && snapshot.devices.length === 0 ? (
        <div className={panel.empty} data-testid="artnet-empty">
          <p>{t('artnet.empty')}</p>
          <p className={styles.note}>
            {t('artnet.emptyHint', { seconds: Math.round(snapshot.pollIntervalMs / 1000) })}
          </p>
        </div>
      ) : null}

      {snapshot && snapshot.devices.length > 0 ? (
        <div className={styles.cards}>
          {snapshot.devices.map((device) => (
            <DeviceCard
              key={device.id}
              device={device}
              flags={flags}
              seen={ageSeconds(device.ageMs, devices.receivedAt, now)}
              canAssign={canAssign}
              open={open.has(device.id)}
              onToggle={() => toggle(device.id)}
              onAssign={(port) => setAssignFor({ device, port })}
              onForget={(id) => forget.mutate(id, { onError: fail })}
            />
          ))}
        </div>
      ) : null}

      <AssignDialog
        target={assignFor}
        busy={busy}
        onClose={() => setAssignFor(null)}
        onBeacon={sendBeacon}
        onNode={setConfirm}
      />
      <ConfirmProgramDialog
        request={confirm}
        busy={busy}
        onClose={() => setConfirm(null)}
        onConfirm={program}
      />
    </div>
  );
}

export const artnetDevicesPanel = definePanel({
  id: 'artnetDevices',
  titleKey: 'artnet.panelTitle',
  descriptionKey: 'artnet.panelDescription',
  icon: GridIcon,
  component: ArtnetDevicesPanel,
  permission: 'output.configure',
  singleton: true,
});
