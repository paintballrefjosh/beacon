import { artnetOverrideId } from '@beacon/core';
import type {
  ArtnetAssign,
  ArtnetDeviceView,
  ArtnetFix,
  ArtnetFlag,
  ArtnetPortKey,
  ArtnetPortView,
  ArtnetSnapshot,
} from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useArtnetAlias,
  useArtnetAssign,
  useArtnetDevices,
  useArtnetForget,
  useArtnetMapping,
  useArtnetOverride,
  useArtnetPoll,
} from '../api/artnet.js';
import { useCan } from '../api/session.js';
import {
  ageSeconds,
  deviceLabel,
  estaInitials,
  flagsOfPort,
  hexCode,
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

// ---- overriding the universe of a port ------------------------------------------------------

interface PortTarget {
  device: ArtnetDeviceView;
  port: ArtnetPortView;
}

type OverrideRequest = ArtnetPortKey & { universe: number; addOutput: boolean };

function portKeyOf(device: ArtnetDeviceView, port: ArtnetPortView): ArtnetPortKey {
  return { deviceId: device.id, bindIndex: port.bindIndex, slot: port.slot };
}

interface OverrideProps {
  /** The Beacon universes that have an Art-Net output. */
  universes: readonly number[];
  routing: boolean;
  busy: boolean;
  onClose: () => void;
  onApply: (request: OverrideRequest) => void;
}

function OverrideDialog(props: OverrideProps & { target: PortTarget | null }) {
  const { target, onClose } = props;
  const { t } = useTranslation();
  return (
    <Modal
      open={target !== null}
      onOpenChange={(next) => !next && onClose()}
      title={t('artnet.override.title', {
        port: target?.port.number ?? 0,
        name: target ? deviceLabel(target.device) : '',
      })}
      description={t('artnet.override.intro')}
    >
      {target ? (
        <OverrideForm
          {...props}
          key={artnetOverrideId(portKeyOf(target.device, target.port))}
          target={target}
        />
      ) : null}
    </Modal>
  );
}

function OverrideForm(props: OverrideProps & { target: PortTarget }) {
  const { target, universes, routing, busy, onClose, onApply } = props;
  const { device, port } = target;
  const { t } = useTranslation();
  const [text, setText] = useState(String(port.override?.universe ?? port.universe));
  const [addOutput, setAddOutput] = useState(true);
  const universe = text.trim() === '' ? Number.NaN : Number(text);
  const valid = Number.isInteger(universe) && universe >= 1 && universe <= 32768;
  const missing = valid && !universes.includes(universe);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    onApply({ ...portKeyOf(device, port), universe, addOutput: missing && addOutput });
  };
  return (
    <form onSubmit={submit} noValidate className={styles.dialogBody}>
      <Field
        label={t('artnet.override.universe')}
        error={valid ? undefined : t('artnet.override.invalid')}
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
      <p className={styles.note}>
        {t('artnet.override.explain', {
          universe: valid ? universe : '?',
          ip: device.ip,
          address: port.address,
          node: port.universe,
        })}
      </p>
      {missing ? (
        <>
          <label className={controls.checkbox}>
            <input
              type="checkbox"
              checked={addOutput}
              onChange={(event) => setAddOutput(event.target.checked)}
            />
            {t('artnet.override.addOutput', { universe })}
          </label>
          {!addOutput ? (
            <p className={styles.warning} role="note">
              {t('artnet.override.noOutput', { universe })}
            </p>
          ) : null}
        </>
      ) : null}
      {!routing ? (
        <p className={styles.warning} role="note">
          {t('artnet.override.routingOff')}
        </p>
      ) : null}
      <div className={styles.row}>
        <span className={styles.grow} />
        <Button size="touch" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button
          size="touch"
          variant="primary"
          type="submit"
          disabled={busy || !valid}
          data-testid="artnet-override-submit"
        >
          {t('artnet.override.apply')}
        </Button>
      </div>
    </form>
  );
}

// ---- flags ----------------------------------------------------------------------------------

function fixLabel(t: T, fix: ArtnetFix) {
  switch (fix.kind) {
    case 'beacon-send':
      return fix.portAddress === undefined
        ? t('artnet.fix.beaconSend', { universe: fix.universe })
        : t('artnet.fix.beaconSendAs', {
            universe: fix.universe,
            address: `${(fix.portAddress >> 8) & 0x7f}:${(fix.portAddress >> 4) & 0xf}:${fix.portAddress & 0xf}`,
          });
    case 'beacon-remove':
      return fix.universe === undefined
        ? t('artnet.fix.beaconRemoveAll', { ip: fix.address })
        : t('artnet.fix.beaconRemove', { universe: fix.universe, ip: fix.address });
    case 'add-output':
      return t('artnet.fix.addOutput', { universe: fix.universe });
    case 'override-clear':
      return t('artnet.fix.overrideClear', { port: fix.port });
  }
}

const FLAG_KEYS = {
  'port-unfed': 'artnet.flag.portUnfed',
  'route-unheard': 'artnet.flag.routeUnheard',
  'duplicate-output': 'artnet.flag.duplicateOutput',
  'node-offline': 'artnet.flag.offlineUnicast',
  'override-no-output': 'artnet.flag.overrideNoOutput',
  'override-unreachable': 'artnet.flag.overrideUnreachable',
  'override-conflict': 'artnet.flag.overrideConflict',
  'override-shared': 'artnet.flag.overrideShared',
  'override-replaces-unicast': 'artnet.flag.overrideReplaces',
} as const;

/** The sentence of a flag. */
function flagMessage(t: T, flag: ArtnetFlag): string {
  if (flag.kind === 'node-offline' && flag.variant === 'auto') {
    return t('artnet.flag.offlineAuto', flag.params);
  }
  if (flag.kind === 'node-offline' && flag.variant === 'mapped') {
    return t('artnet.flag.offlineMapped', flag.params);
  }
  if (flag.kind === 'node-offline' && flag.variant === 'missing') {
    return t('artnet.flag.offlineMissing', flag.params);
  }
  return t(FLAG_KEYS[flag.kind], flag.params);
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
          {flagMessage(t, flag)}
        </span>
        {flag.fixes.length > 0 || (flag.deviceId && onForget && flag.kind === 'node-offline') ? (
          <div className={styles.fixes}>
            {flag.fixes.map((fix, index) => (
              <Button
                key={index}
                disabled={busy}
                variant={fix.kind === 'override-clear' ? 'default' : 'primary'}
                data-testid={`artnet-fix-${fix.kind}`}
                onClick={() => onFix(fix)}
              >
                {fixLabel(t, fix)}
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
  routing: boolean;
  canEdit: boolean;
  busy: boolean;
  onOverride: () => void;
  onClear: () => void;
}) {
  const { device, port, flagged, routing, canEdit, busy, onOverride, onClear } = props;
  const { t } = useTranslation();
  const output = port.direction === 'output';
  const dmx = output && port.protocol === 'dmx' && !port.sacn;
  const fed = port.feeds.length > 0;
  const override = port.override;
  const canOverride = dmx && !device.excluded;
  const state = !canOverride || !device.online ? 'muted' : fed ? 'ok' : 'warn';
  const named = { port: port.number, name: deviceLabel(device) };
  return (
    <li
      className={styles.port}
      data-state={state}
      data-flagged={flagged}
      data-overridden={override !== null}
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
          {override
            ? t('artnet.port.override', { universe: override.universe, node: port.universe })
            : t('artnet.port.universe', { universe: port.universe })}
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
        {override && !routing ? (
          <span className={styles.note}>{t('artnet.port.notApplied')}</span>
        ) : null}
      </span>
      <span className={styles.portFlags}>
        {override ? (
          <span className={`${controls.badge} ${styles.overrideBadge}`}>
            <span aria-hidden="true">⇄</span> {t('artnet.port.overridden')}
          </span>
        ) : null}
        {dmx && port.shortCircuit ? (
          <span className={`${controls.badge} ${styles.badBadge}`}>
            {t('artnet.port.shortCircuit')}
          </span>
        ) : null}
        {dmx && port.merging ? (
          <span className={controls.badge}>{t(`artnet.port.merge.${port.mergeMode}`)}</span>
        ) : null}
      </span>
      {canEdit && output && (canOverride || override) ? (
        <span className={styles.portAction}>
          {override ? (
            <Button
              disabled={busy}
              aria-label={t('artnet.override.clearOf', named)}
              data-testid="artnet-override-clear"
              onClick={onClear}
            >
              {t('artnet.override.clear')}
            </Button>
          ) : null}
          {canOverride ? (
            <Button
              variant={override ? 'ghost' : 'default'}
              aria-label={t('artnet.override.open', named)}
              data-testid="artnet-override-open"
              onClick={onOverride}
            >
              {override ? t('artnet.override.change') : t('artnet.override.button')}
            </Button>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

function Facts({ device }: { device: ArtnetDeviceView }) {
  const { t } = useTranslation();
  const initials = estaInitials(device.estaManufacturer);
  const rows: [string, string][] = [
    ...(device.alias
      ? ([[t('artnet.facts.ownName'), device.shortName || device.longName || device.ip]] as [
          string,
          string,
        ][])
      : []),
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

/** The name Beacon shows a node under: the node's own, or one given here. */
function AliasForm(props: {
  device: ArtnetDeviceView;
  busy: boolean;
  onSave: (alias: string | null) => void;
}) {
  const { device, busy, onSave } = props;
  const { t } = useTranslation();
  const [text, setText] = useState(device.alias ?? '');
  // A name set from another computer (or undone) shows here too.
  useEffect(() => setText(device.alias ?? ''), [device.alias]);
  const own = device.shortName || device.longName || device.ip;
  const trimmed = text.trim();
  const changed = trimmed !== (device.alias ?? '');
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (changed) onSave(trimmed === '' ? null : trimmed);
  };
  return (
    <form onSubmit={submit} className={styles.aliasForm} data-testid="artnet-alias-form">
      <label className={styles.aliasLabel}>
        <span>{t('artnet.alias.label')}</span>
        <input
          className={controls.input}
          value={text}
          maxLength={60}
          placeholder={own}
          data-testid="artnet-alias-input"
          onChange={(event) => setText(event.target.value)}
        />
      </label>
      <Button type="submit" disabled={busy || !changed} data-testid="artnet-alias-save">
        {t('artnet.alias.save')}
      </Button>
      {device.alias ? (
        <Button
          variant="ghost"
          disabled={busy}
          title={t('artnet.alias.clearHint', { name: own })}
          data-testid="artnet-alias-clear"
          onClick={() => onSave(null)}
        >
          {t('artnet.alias.clear')}
        </Button>
      ) : null}
      <p className={styles.note}>{t('artnet.alias.hint')}</p>
    </form>
  );
}

function DeviceCard(props: {
  device: ArtnetDeviceView;
  flags: readonly ArtnetFlag[];
  seen: number;
  routing: boolean;
  canEdit: boolean;
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  onOverride: (port: ArtnetPortView) => void;
  onClear: (port: ArtnetPortView) => void;
  onForget: (deviceId: string) => void;
  onMap: (device: ArtnetDeviceView, mapped: boolean) => void;
  onAlias: (device: ArtnetDeviceView, alias: string | null) => void;
}) {
  const { device, flags, seen, routing, canEdit, busy, open, onToggle } = props;
  const { onOverride, onClear, onForget, onMap, onAlias } = props;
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
        {device.receivesUnicast ? (
          <span className={`${controls.badge} ${controls.badgeAccent}`}>
            {t('artnet.receivesUnicast')}
          </span>
        ) : null}
        {device.excluded ? <span className={controls.badge}>{t('artnet.excluded')}</span> : null}
        {!device.excluded && !device.mapped ? (
          <span className={controls.badge} data-testid="artnet-unmapped-badge">
            {t('artnet.unmappedBadge')}
          </span>
        ) : null}
        <span className={styles.grow} />
        <span className={styles.seen} data-testid="artnet-seen">
          {device.lastSeenAt.startsWith('1970')
            ? t('artnet.neverHeard')
            : device.online
              ? t('artnet.lastSeen', { seconds: seen })
              : t('artnet.offlineSince', { seconds: seen, count: device.missedPolls })}
        </span>
        {canEdit && !device.excluded ? (
          <Button
            variant={device.mapped ? 'default' : 'primary'}
            disabled={busy}
            data-testid={device.mapped ? 'artnet-unmap' : 'artnet-map'}
            title={device.mapped ? t('artnet.unmapHint') : t('artnet.mapHint')}
            aria-label={t(device.mapped ? 'artnet.unmapOf' : 'artnet.mapOf', {
              name: deviceLabel(device),
            })}
            onClick={() => onMap(device, !device.mapped)}
          >
            {t(device.mapped ? 'artnet.unmap' : 'artnet.map')}
          </Button>
        ) : null}
        <Button
          aria-expanded={open}
          aria-label={t('artnet.details', { name: deviceLabel(device) })}
          onClick={onToggle}
        >
          {open ? t('artnet.hideDetails') : t('artnet.showDetails')}
        </Button>
      </header>
      {open && canEdit ? (
        <AliasForm device={device} busy={busy} onSave={(alias) => onAlias(device, alias)} />
      ) : null}
      {open && device.ports.length > 0 ? (
        <ul className={styles.ports} aria-label={t('artnet.ports', { name: deviceLabel(device) })}>
          {device.ports.map((port) => (
            <PortRow
              key={`${port.direction}-${port.number}`}
              device={device}
              port={port}
              flagged={flagsOfPort(flags, device, port).length > 0}
              routing={routing}
              canEdit={canEdit}
              busy={busy}
              onOverride={() => onOverride(port)}
              onClear={() => onClear(port)}
            />
          ))}
        </ul>
      ) : open ? (
        <p className={styles.note}>{t('artnet.noPorts')}</p>
      ) : null}
      {open ? <Facts device={device} /> : null}
      {open && !device.online ? (
        <div className={styles.fixes}>
          <Button
            variant="ghost"
            title={t('artnet.forgetHint')}
            onClick={() => onForget(device.id)}
          >
            {t('artnet.forget')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

// ---- overrides of ports that are not there --------------------------------------------------

type StoredOverride = ArtnetSnapshot['overrides'][number];

function AwayOverrides(props: {
  overrides: readonly StoredOverride[];
  canEdit: boolean;
  busy: boolean;
  onClear: (override: StoredOverride) => void;
}) {
  const { overrides, canEdit, busy, onClear } = props;
  const { t } = useTranslation();
  if (overrides.length === 0) return null;
  return (
    <section aria-labelledby="artnet-away" className={panel.section} data-testid="artnet-away">
      <h2 id="artnet-away" className={panel.sectionTitle}>
        {t('artnet.away.title')}
      </h2>
      <ul className={styles.away}>
        {overrides.map((override) => (
          <li key={override.id} className={styles.row}>
            <span className={styles.grow}>
              {t('artnet.away.item', {
                name: override.deviceName,
                port: override.port,
                universe: override.universe,
              })}
            </span>
            {canEdit ? (
              <Button
                disabled={busy}
                aria-label={t('artnet.override.clearOf', {
                  port: override.port,
                  name: override.deviceName,
                })}
                onClick={() => onClear(override)}
              >
                {t('artnet.override.clear')}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---- the panel ------------------------------------------------------------------------------

/**
 * The device list. `focusUnmapped` scrolls to the nodes that are not mapped and focuses the
 * first one (the status bar's "not mapped" flag asks for it).
 */
export function ArtnetDevicesView(props: { focusUnmapped?: number }) {
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const openSettings = useOpenSettings();
  const devices = useArtnetDevices();
  const poll = useArtnetPoll();
  const assign = useArtnetAssign();
  const override = useArtnetOverride();
  const forget = useArtnetForget();
  const mapping = useArtnetMapping();
  const aliasing = useArtnetAlias();
  const now = useNow();
  const unmappedRef = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [overrideFor, setOverrideFor] = useState<PortTarget | null>(null);

  const snapshot = devices.data;
  const canEdit = can('output.configure');
  const busy = assign.isPending || override.isPending || mapping.isPending || aliasing.isPending;
  const fail = (error: unknown) => toast.push({ kind: 'error', message: errorMessage(t, error) });
  const succeed = (message: string) => toast.push({ kind: 'success', message });

  const change = (body: ArtnetAssign) =>
    assign.mutate(body, {
      onSuccess: () =>
        succeed(
          body.mode === 'beacon'
            ? t('artnet.toast.beacon', { universe: body.universe, ip: body.address })
            : body.mode === 'add-output'
              ? t('artnet.toast.outputAdded', { universe: body.universe })
              : t('artnet.toast.removed', { ip: body.address }),
        ),
      onError: fail,
    });

  const clear = ({ deviceId, bindIndex, slot }: ArtnetPortKey, port: number) =>
    override.mutate(
      { deviceId, bindIndex, slot, universe: null },
      { onSuccess: () => succeed(t('artnet.toast.cleared', { port })), onError: fail },
    );

  const setOverride = (request: OverrideRequest) => {
    const target = overrideFor;
    if (!target) return;
    override.mutate(request, {
      onSuccess: () => {
        setOverrideFor(null);
        succeed(
          t('artnet.toast.overridden', {
            port: target.port.number,
            name: deviceLabel(target.device),
            universe: request.universe,
          }),
        );
      },
      onError: fail,
    });
  };

  const runFix = (fix: ArtnetFix) => {
    switch (fix.kind) {
      case 'beacon-send':
        change({
          mode: 'beacon',
          universe: fix.universe,
          address: fix.address,
          ...(fix.portAddress !== undefined ? { portAddress: fix.portAddress } : {}),
        });
        return;
      case 'beacon-remove':
        change({
          mode: 'beacon-remove',
          address: fix.address,
          ...(fix.universe !== undefined ? { universe: fix.universe } : {}),
        });
        return;
      case 'add-output':
        change({ mode: 'add-output', universe: fix.universe });
        return;
      case 'override-clear':
        clear(fix, fix.port);
        return;
    }
  };

  const setMapped = (device: ArtnetDeviceView, mapped: boolean) =>
    mapping.mutate(
      { deviceId: device.id, mapped },
      {
        onSuccess: () =>
          succeed(
            t(mapped ? 'artnet.toast.mapped' : 'artnet.toast.unmapped', {
              name: deviceLabel(device),
            }),
          ),
        onError: fail,
      },
    );

  const setAlias = (device: ArtnetDeviceView, alias: string | null) =>
    aliasing.mutate(
      { deviceId: device.id, alias },
      {
        onSuccess: () =>
          succeed(
            alias
              ? t('artnet.toast.named', { name: alias })
              : t('artnet.toast.unnamed', { name: deviceLabel({ ...device, alias: null }) }),
          ),
        onError: fail,
      },
    );

  // Scroll to the nodes that are not mapped, and focus the first one's Map button.
  const hasUnmapped = (snapshot?.devices ?? []).some((d) => !d.mapped && !d.excluded);
  useEffect(() => {
    if (props.focusUnmapped === undefined || !hasUnmapped) return;
    const section = unmappedRef.current;
    if (!section) return;
    section.scrollIntoView?.({ block: 'start' });
    section.querySelector<HTMLElement>('[data-testid="artnet-map"]')?.focus();
  }, [props.focusUnmapped, hasUnmapped]);

  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const onlineCount = snapshot?.devices.filter((device) => device.online).length ?? 0;
  const flags = snapshot?.flags ?? [];
  const forgetDevice = canEdit ? (id: string) => forget.mutate(id, { onError: fail }) : null;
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
        {canEdit ? (
          <Button variant="ghost" onClick={() => openSettings('outputSettings')}>
            {t('artnet.outputSettings')}
          </Button>
        ) : null}
        <span className={panel.spacer} />
        {snapshot ? (
          <span className={styles.summary} data-testid="artnet-summary">
            {t('artnet.summary', { online: onlineCount, total: snapshot.devices.length })}
            {' · '}
            {t('artnet.mappedSummary', { mapped: snapshot.devices.filter((d) => d.mapped).length })}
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
      {snapshot && !snapshot.routing ? (
        <p className={styles.warning} role="status" data-testid="artnet-routing-off">
          {t('artnet.routingOff')}
        </p>
      ) : null}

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
                busy={busy || !canEdit}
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

      {snapshot && snapshot.devices.length > 0
        ? (() => {
            const card = (device: ArtnetDeviceView) => (
              <DeviceCard
                key={device.id}
                device={device}
                flags={flags}
                seen={ageSeconds(device.ageMs, devices.receivedAt, now)}
                routing={snapshot.routing}
                canEdit={canEdit}
                busy={busy}
                open={open.has(device.id)}
                onToggle={() => toggle(device.id)}
                onOverride={(port) => setOverrideFor({ device, port })}
                onClear={(port) => clear(portKeyOf(device, port), port.number)}
                onForget={(id) => forget.mutate(id, { onError: fail })}
                onMap={setMapped}
                onAlias={setAlias}
              />
            );
            const unmapped = snapshot.devices.filter((d) => !d.mapped && !d.excluded);
            const mappedNodes = snapshot.devices.filter((d) => d.mapped && !d.excluded);
            const others = snapshot.devices.filter((d) => d.excluded);
            return (
              <>
                {unmapped.length > 0 ? (
                  <section
                    ref={unmappedRef}
                    aria-labelledby="artnet-unmapped"
                    className={panel.section}
                    data-testid="artnet-unmapped"
                  >
                    <h2 id="artnet-unmapped" className={panel.sectionTitle}>
                      {t('artnet.unmappedTitle', { count: unmapped.length })}
                    </h2>
                    <p className={styles.note}>{t('artnet.unmappedHint')}</p>
                    <div className={styles.cards}>{unmapped.map(card)}</div>
                  </section>
                ) : null}
                {mappedNodes.length > 0 ? (
                  <section
                    aria-labelledby="artnet-mapped"
                    className={panel.section}
                    data-testid="artnet-mapped"
                  >
                    <h2 id="artnet-mapped" className={panel.sectionTitle}>
                      {t('artnet.mappedTitle', { count: mappedNodes.length })}
                    </h2>
                    <div className={styles.cards}>{mappedNodes.map(card)}</div>
                  </section>
                ) : null}
                {others.length > 0 ? (
                  <section aria-labelledby="artnet-other" className={panel.section}>
                    <h2 id="artnet-other" className={panel.sectionTitle}>
                      {t('artnet.otherTitle')}
                    </h2>
                    <div className={styles.cards}>{others.map(card)}</div>
                  </section>
                ) : null}
              </>
            );
          })()
        : null}

      <AwayOverrides
        overrides={snapshot?.overrides.filter((entry) => !entry.present) ?? []}
        canEdit={canEdit}
        busy={busy}
        onClear={(entry) => clear(entry, entry.port)}
      />

      <OverrideDialog
        target={overrideFor}
        universes={snapshot?.universes ?? []}
        routing={snapshot?.routing ?? true}
        busy={busy}
        onClose={() => setOverrideFor(null)}
        onApply={setOverride}
      />
    </div>
  );
}

function ArtnetDevicesPanel() {
  return <ArtnetDevicesView />;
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
