import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { rdmKeys, useRdmDevices, useRdmEvents, useRdmLines } from '../api/rdm.js';
import {
  countOf,
  rdmDiscover,
  rdmIdentify,
  rdmPatch,
  rdmRefresh,
  rdmSetAddress,
  rdmSetLabel,
  rdmSetPersonality,
} from '../api/rdm-contract.js';
import type { RdmDevice, RdmLine, RdmPatchMode } from '../api/rdm-contract.js';
import { useFixtures, useProfiles } from '../api/rig-queries.js';
import { useCommand } from '../api/use-command.js';
import {
  checkAddress,
  confidenceLabel,
  deviceEnd,
  deviceName,
  overlappingUids,
  patchedSpans,
  personalityLabel,
  planPatch,
} from '../lib/rdm.js';
import type { AddressSpan, PatchPlan } from '../lib/rdm.js';
import { queryKeys } from '../lib/changes.js';
import { rigKeys } from '../lib/rig-cache.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { ListIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { definePanel } from './panel-definition.js';
import styles from './rdm.module.css';

// ---- dialogs -------------------------------------------------------------------------------

function AddressDialog(props: {
  device: RdmDevice | null;
  others: readonly AddressSpan[];
  busy: boolean;
  onClose: () => void;
  onSave: (device: RdmDevice, address: number) => void;
}) {
  const { device, others, busy, onClose, onSave } = props;
  const { t } = useTranslation();
  return (
    <Modal
      open={device !== null}
      onOpenChange={(next) => !next && onClose()}
      title={t('rdm.address.title', { name: device ? deviceName(device) : '' })}
    >
      {device ? (
        <AddressForm
          key={device.uid}
          device={device}
          others={others}
          busy={busy}
          onClose={onClose}
          onSave={onSave}
        />
      ) : null}
    </Modal>
  );
}

function AddressForm(props: {
  device: RdmDevice;
  others: readonly AddressSpan[];
  busy: boolean;
  onClose: () => void;
  onSave: (device: RdmDevice, address: number) => void;
}) {
  const { device, others, busy, onClose, onSave } = props;
  const { t } = useTranslation();
  const [text, setText] = useState(String(device.startAddress));
  const address = text.trim() === '' ? Number.NaN : Number(text);
  const check = checkAddress(address, device.footprint, others);
  const end = Number.isInteger(address) ? address + Math.max(device.footprint, 1) - 1 : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (check.problem === null) onSave(device, address);
  };
  return (
    <form onSubmit={submit} noValidate className={styles.form}>
      <Field
        label={t('rdm.address.label')}
        hint={t('rdm.address.hint', { max: check.max, footprint: device.footprint })}
        error={check.problem ? t('rdm.address.invalid', { max: check.max }) : undefined}
      >
        <input
          className={controls.input}
          type="number"
          min={1}
          max={check.max}
          value={text}
          autoFocus
          onChange={(event) => setText(event.target.value)}
        />
      </Field>
      {end !== null && check.problem === null ? (
        <p className={styles.note}>{t('rdm.address.range', { start: address, end })}</p>
      ) : null}
      {check.overlaps.length > 0 ? (
        <p className={styles.warning} role="status">
          {t('rdm.address.overlap', { names: check.overlaps.join(', ') })}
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
          disabled={busy || check.problem !== null || address === device.startAddress}
        >
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}

function LabelDialog(props: {
  device: RdmDevice | null;
  busy: boolean;
  onClose: () => void;
  onSave: (device: RdmDevice, label: string) => void;
}) {
  const { device, busy, onClose, onSave } = props;
  const { t } = useTranslation();
  return (
    <Modal
      open={device !== null}
      onOpenChange={(next) => !next && onClose()}
      title={t('rdm.label.title', { name: device ? deviceName(device) : '' })}
    >
      {device ? (
        <LabelForm key={device.uid} device={device} busy={busy} onClose={onClose} onSave={onSave} />
      ) : null}
    </Modal>
  );
}

function LabelForm(props: {
  device: RdmDevice;
  busy: boolean;
  onClose: () => void;
  onSave: (device: RdmDevice, label: string) => void;
}) {
  const { device, busy, onClose, onSave } = props;
  const { t } = useTranslation();
  const [label, setLabel] = useState(device.label ?? '');
  return (
    <form
      noValidate
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        onSave(device, label.trim());
      }}
    >
      <Field label={t('rdm.label.label')} hint={t('rdm.label.hint')}>
        <input
          className={controls.input}
          value={label}
          maxLength={32}
          autoFocus
          autoComplete="off"
          onChange={(event) => setLabel(event.target.value)}
        />
      </Field>
      <div className={styles.row}>
        <span className={styles.grow} />
        <Button size="touch" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button size="touch" variant="primary" type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}

function PatchDialog(props: {
  plan: PatchPlan | null;
  universe: number;
  busy: boolean;
  onClose: () => void;
  onConfirm: (plan: PatchPlan) => void;
}) {
  const { plan, universe, busy, onClose, onConfirm } = props;
  const { t } = useTranslation();
  return (
    <Modal
      open={plan !== null}
      onOpenChange={(next) => !next && onClose()}
      title={plan?.mode === 'create' ? t('rdm.patch.createTitle') : t('rdm.patch.readdressTitle')}
      description={
        plan?.mode === 'create' ? t('rdm.patch.createIntro') : t('rdm.patch.readdressIntro')
      }
      wide
      footer={
        <>
          <Button size="touch" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={busy || !plan || plan.changes.length === 0}
            onClick={() => plan && onConfirm(plan)}
          >
            {plan?.mode === 'create'
              ? t('rdm.patch.confirmCreate', { count: plan.changes.length })
              : t('rdm.patch.confirmReaddress', { count: plan?.changes.length ?? 0 })}
          </Button>
        </>
      }
    >
      {plan ? (
        <div className={styles.form}>
          {plan.changes.length === 0 ? (
            <p className={styles.warning} role="status">
              {t('rdm.patch.nothing')}
            </p>
          ) : (
            <ul className={styles.changeList} aria-label={t('rdm.patch.changes')}>
              {plan.changes.map((change) => (
                <li key={change.device.uid} data-testid={`change-${change.device.uid}`}>
                  <strong>{deviceName(change.device)}</strong>
                  <span className={styles.mono}>{change.device.uid}</span>
                  <span>
                    {plan.mode === 'create'
                      ? t('rdm.patch.createChange', {
                          profile: change.device.match?.name ?? '',
                          universe,
                          address: change.address,
                        })
                      : t('rdm.patch.readdressChange', {
                          fixture: change.fixtureName ?? '',
                          from: change.from ?? 0,
                          to: change.address,
                        })}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {plan.skipped.length > 0 ? (
            <section aria-label={t('rdm.patch.skippedTitle')}>
              <h3 className={styles.subtitle}>{t('rdm.patch.skippedTitle')}</h3>
              <ul className={styles.skipList}>
                {plan.skipped.map((entry) => (
                  <li key={entry.device.uid}>
                    {deviceName(entry.device)} ({entry.device.uid}):{' '}
                    {t(`rdm.patch.skip.${entry.reason}`)}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}

// ---- the device table ----------------------------------------------------------------------

function Details(props: { device: RdmDevice; busy: boolean; onRefresh: () => void }) {
  const { device, busy, onRefresh } = props;
  const { t } = useTranslation();
  return (
    <div className={styles.details} data-testid={`details-${device.uid}`}>
      <dl className={styles.facts}>
        <dt>{t('rdm.details.software')}</dt>
        <dd>{device.softwareVersion ?? t('rdm.details.unknown')}</dd>
        <dt>{t('rdm.details.lampHours')}</dt>
        <dd>{device.lampHours ?? t('rdm.details.unknown')}</dd>
        <dt>{t('rdm.details.ids')}</dt>
        <dd className={styles.mono}>
          {device.manufacturerId} / {device.modelId}
        </dd>
      </dl>
      <div>
        <h4 className={styles.subtitle}>{t('rdm.details.sensors')}</h4>
        {device.sensors && device.sensors.length > 0 ? (
          <ul className={styles.skipList}>
            {device.sensors.map((sensor) => (
              <li key={sensor.name}>
                {sensor.name}: {sensor.value}
                {sensor.unit ? ` ${sensor.unit}` : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.note}>{t('rdm.details.noSensors')}</p>
        )}
      </div>
      <div>
        <h4 className={styles.subtitle}>{t('rdm.details.status')}</h4>
        {device.status && device.status.length > 0 ? (
          <ul className={styles.skipList}>
            {device.status.map((entry, index) => (
              <li key={index}>
                <span className={controls.badge}>{entry.type}</span> {entry.text}
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.note}>{t('rdm.details.noStatus')}</p>
        )}
      </div>
      <div>
        <Button disabled={busy} onClick={onRefresh}>
          {t('rdm.details.refresh')}
        </Button>
      </div>
    </div>
  );
}

function RdmPanel() {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const lines = useRdmLines();
  const [lineChoice, setLineChoice] = useState<string | null>(null);
  const line: RdmLine | undefined =
    lines.data?.find((candidate) => candidate.id === lineChoice) ?? lines.data?.[0];
  const lineId = line?.id ?? null;
  const devicesQuery = useRdmDevices(lineId);
  const devices = useMemo(() => devicesQuery.data ?? [], [devicesQuery.data]);
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const progress = useRdmEvents();

  const [full, setFull] = useState(false);
  const [identifying, setIdentifying] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [addressFor, setAddressFor] = useState<RdmDevice | null>(null);
  const [labelFor, setLabelFor] = useState<RdmDevice | null>(null);
  const [plan, setPlan] = useState<PatchPlan | null>(null);

  // Forget selections of devices that are gone and per-line state when the line changes.
  useEffect(() => {
    setSelected((current) => {
      const alive = new Set(devices.map((device) => device.uid));
      const next = new Set([...current].filter((uid) => alive.has(uid)));
      return next.size === current.size ? current : next;
    });
  }, [devices]);
  useEffect(() => {
    setIdentifying(new Set());
    setExpanded(new Set());
    setSelected(new Set());
  }, [lineId]);

  const refreshDevices = () => {
    if (lineId) void queryClient.invalidateQueries({ queryKey: rdmKeys.devices(lineId) });
  };

  const discover = useCommand(rdmDiscover, {
    onSuccess: (result, input) => {
      queryClient.setQueryData(rdmKeys.devices(input.lineId), result.devices);
      void queryClient.invalidateQueries({ queryKey: rdmKeys.lines });
      toast.push({
        kind: 'success',
        message: t('rdm.discover.done', {
          count: result.devices.length,
          added: countOf(result.added),
          lost: countOf(result.lost),
        }),
      });
    },
  });
  const identify = useCommand(rdmIdentify);
  const setAddress = useCommand(rdmSetAddress, {
    onSuccess: () => {
      setAddressFor(null);
      refreshDevices();
    },
  });
  const setPersonality = useCommand(rdmSetPersonality, { onSuccess: refreshDevices });
  const setLabel = useCommand(rdmSetLabel, {
    onSuccess: () => {
      setLabelFor(null);
      refreshDevices();
    },
  });
  const refresh = useCommand(rdmRefresh, { onSuccess: refreshDevices });
  const patch = useCommand(rdmPatch, {
    onSuccess: (_result, input) => {
      setPlan(null);
      setSelected(new Set());
      refreshDevices();
      for (const key of [rigKeys.fixtures, queryKeys.patch, queryKeys.history]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      toast.push({
        kind: 'success',
        message:
          input.mode === 'create'
            ? t('rdm.patch.createdToast', { count: input.uids.length })
            : t('rdm.patch.readdressedToast', { count: input.uids.length }),
      });
    },
  });

  const live = lineId ? progress.get(lineId) : undefined;
  const searching = discover.isPending || line?.status === 'discovering';
  const found = live && !live.done ? live.found : devices.length;

  const overlapping = useMemo(() => overlappingUids(devices), [devices]);
  const lineFixtures = fixtures.data ?? [];
  const lineProfiles = profiles.data ?? [];
  const fixtureName = (id: string | undefined) =>
    id ? lineFixtures.find((fixture) => fixture.id === id)?.name : undefined;

  const spansFor = (device: RdmDevice): AddressSpan[] => [
    ...devices
      .filter((other) => other.uid !== device.uid)
      .map((other) => ({
        name: other.label ?? deviceName(other),
        start: other.startAddress,
        end: deviceEnd(other),
      })),
    ...(line ? patchedSpans(lineFixtures, lineProfiles, line.universe, device.fixtureId) : []),
  ];

  const toggle = (set: ReadonlySet<string>, uid: string): Set<string> => {
    const next = new Set(set);
    if (next.has(uid)) next.delete(uid);
    else next.add(uid);
    return next;
  };

  const startPlan = (mode: RdmPatchMode) => {
    if (!line) return;
    const chosen = devices.filter((device) => selected.has(device.uid));
    setPlan(planPatch(mode, chosen, lineFixtures, line.universe));
  };

  const busyUid = (uid: string): boolean =>
    (identify.isPending && identify.variables?.uid === uid) ||
    (setPersonality.isPending && setPersonality.variables?.uid === uid) ||
    (refresh.isPending && refresh.variables?.uid === uid);

  const allSelected = devices.length > 0 && selected.size === devices.length;

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        {lines.data && lines.data.length > 0 ? (
          <Field label={t('rdm.line')}>
            <select
              className={controls.select}
              value={lineId ?? ''}
              onChange={(event) => setLineChoice(event.target.value)}
            >
              {lines.data.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {t('rdm.lineOption', {
                    name: candidate.name,
                    universe: candidate.universe,
                    kind: t(`rdm.kind.${candidate.kind}`),
                  })}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        <Button
          variant="primary"
          size="touch"
          disabled={!line || searching}
          onClick={() =>
            line && discover.mutate({ lineId: line.id, ...(full ? { full: true } : {}) })
          }
        >
          {t('rdm.discover.button')}
        </Button>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={full}
            onChange={(event) => setFull(event.target.checked)}
          />
          {t('rdm.discover.full')}
        </label>
        <span className={panel.spacer} />
        {line ? (
          <span className={styles.lineStatus} data-state={line.status}>
            {t(`rdm.status.${line.status}`)}
          </span>
        ) : null}
      </div>

      {searching ? (
        <div className={styles.progress} role="status" data-testid="rdm-progress">
          <progress aria-label={t('rdm.discover.progressLabel')} />
          <span>{t('rdm.discover.searching', { count: found })}</span>
        </div>
      ) : null}

      {line?.status === 'error' && line.error ? (
        <p className={styles.errorBanner} role="alert">
          {t('rdm.lineError', { error: line.error })}
        </p>
      ) : null}
      {lines.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
      {lines.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
      {lines.data && lines.data.length === 0 ? (
        <div className={panel.empty}>
          <p>{t('rdm.noLines')}</p>
          <p className={styles.note}>{t('rdm.noLinesHint')}</p>
        </div>
      ) : null}

      {line && devicesQuery.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
      {line && devicesQuery.data && devices.length === 0 && !searching ? (
        <div className={panel.empty}>{t('rdm.noDevices')}</div>
      ) : null}

      {devices.length > 0 ? (
        <div className={styles.tableBox}>
          <div className={styles.tableWrap}>
            <table className={panel.table} aria-label={t('rdm.table')}>
              <thead>
                <tr>
                  <th scope="col">
                    <input
                      type="checkbox"
                      aria-label={t('rdm.selectAll')}
                      checked={allSelected}
                      onChange={(event) =>
                        setSelected(
                          event.target.checked ? new Set(devices.map((d) => d.uid)) : new Set(),
                        )
                      }
                    />
                  </th>
                  <th scope="col" className={styles.wideOnly}>
                    {t('rdm.col.uid')}
                  </th>
                  <th scope="col">{t('rdm.col.device')}</th>
                  <th scope="col" className={styles.wideOnly}>
                    {t('rdm.col.label')}
                  </th>
                  <th scope="col">{t('rdm.col.address')}</th>
                  <th scope="col" className={styles.wideOnly}>
                    {t('rdm.col.footprint')}
                  </th>
                  <th scope="col">{t('rdm.col.personality')}</th>
                  <th scope="col">{t('rdm.col.profile')}</th>
                  <th scope="col">{t('rdm.col.patch')}</th>
                  <th scope="col">
                    <span className="sr-only">{t('common.actions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {devices.map((device) => {
                  const open = expanded.has(device.uid);
                  const on = identifying.has(device.uid);
                  const clash = device.conflict || overlapping.has(device.uid);
                  const patched = fixtureName(device.fixtureId);
                  const busy = busyUid(device.uid);
                  return (
                    <Fragment key={device.uid}>
                      <tr
                        data-testid={`rdm-row-${device.uid}`}
                        data-selected={selected.has(device.uid)}
                      >
                        <td>
                          <input
                            type="checkbox"
                            aria-label={t('rdm.select', { uid: device.uid })}
                            checked={selected.has(device.uid)}
                            onChange={() => setSelected(toggle(selected, device.uid))}
                          />
                        </td>
                        <td className={`${styles.mono} ${styles.wideOnly}`}>{device.uid}</td>
                        <td>
                          {deviceName(device)}
                          {/* In a narrow panel the UID and label columns fold into this cell. */}
                          <span className={`${styles.mono} ${styles.narrowOnly}`}>
                            {device.uid}
                            {device.label ? ` · ${device.label}` : ''}
                          </span>
                        </td>
                        <td className={styles.wideOnly}>
                          {device.label ?? <span className={styles.muted}>{t('rdm.noLabel')}</span>}
                        </td>
                        <td className={styles.mono} data-testid={`address-${device.uid}`}>
                          {device.startAddress}–{deviceEnd(device)}
                        </td>
                        <td className={styles.wideOnly}>{device.footprint}</td>
                        <td>
                          {device.personality.count > 1 ? (
                            <select
                              className={styles.compactSelect}
                              aria-label={t('rdm.personalityOf', { uid: device.uid })}
                              value={device.personality.current}
                              disabled={busy}
                              onChange={(event) =>
                                line &&
                                setPersonality.mutate({
                                  lineId: line.id,
                                  uid: device.uid,
                                  personality: Number(event.target.value),
                                })
                              }
                            >
                              {Array.from(
                                { length: device.personality.count },
                                (_, i) => i + 1,
                              ).map((n) => (
                                <option key={n} value={n}>
                                  {personalityLabel(device, n)}
                                </option>
                              ))}
                            </select>
                          ) : (
                            personalityLabel(device, device.personality.current)
                          )}
                        </td>
                        <td>
                          {device.match ? (
                            <span>
                              {device.match.name}{' '}
                              <span className={`${controls.badge} ${controls.badgeAccent}`}>
                                {confidenceLabel(t, device.match.confidence)}
                              </span>
                            </span>
                          ) : (
                            <span className={styles.muted}>{t('rdm.noMatch')}</span>
                          )}
                        </td>
                        <td>
                          <div className={styles.badges}>
                            {device.fixtureId ? (
                              <span className={`${controls.badge} ${styles.okBadge}`}>
                                {patched ? t('rdm.patchedAs', { name: patched }) : t('rdm.patched')}
                              </span>
                            ) : null}
                            {clash ? (
                              <span className={`${controls.badge} ${styles.badBadge}`}>
                                {t('rdm.conflict')}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td>
                          <div className={styles.actions}>
                            <Button
                              aria-pressed={on}
                              variant={on ? 'primary' : 'default'}
                              disabled={busy}
                              onClick={() =>
                                line &&
                                identify.mutate(
                                  { lineId: line.id, uid: device.uid, on: !on },
                                  {
                                    onSuccess: () =>
                                      setIdentifying(toggle(identifying, device.uid)),
                                  },
                                )
                              }
                            >
                              {t('rdm.identify')}
                            </Button>
                            <Button onClick={() => setAddressFor(device)}>
                              {t('rdm.editAddress')}
                            </Button>
                            <Button onClick={() => setLabelFor(device)}>
                              {t('rdm.editLabel')}
                            </Button>
                            <Button
                              aria-expanded={open}
                              onClick={() => setExpanded(toggle(expanded, device.uid))}
                            >
                              {t('rdm.details.toggle')}
                            </Button>
                          </div>
                        </td>
                      </tr>
                      {open ? (
                        <tr className={styles.detailRow}>
                          <td colSpan={10}>
                            <Details
                              device={device}
                              busy={busy}
                              onRefresh={() =>
                                line && refresh.mutate({ lineId: line.id, uid: device.uid })
                              }
                            />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {selected.size > 0 ? (
        <div className={styles.bulk} role="region" aria-label={t('rdm.bulk.label')}>
          <strong>{t('rdm.bulk.selected', { count: selected.size })}</strong>
          <Button variant="primary" onClick={() => startPlan('create')}>
            {t('rdm.bulk.create')}
          </Button>
          <Button onClick={() => startPlan('readdress')}>{t('rdm.bulk.readdress')}</Button>
          <Button variant="ghost" onClick={() => setSelected(new Set())}>
            {t('rdm.bulk.clear')}
          </Button>
        </div>
      ) : null}

      <AddressDialog
        device={addressFor}
        others={addressFor ? spansFor(addressFor) : []}
        busy={setAddress.isPending}
        onClose={() => setAddressFor(null)}
        onSave={(device, address) =>
          line && setAddress.mutate({ lineId: line.id, uid: device.uid, address })
        }
      />
      <LabelDialog
        device={labelFor}
        busy={setLabel.isPending}
        onClose={() => setLabelFor(null)}
        onSave={(device, label) =>
          line && setLabel.mutate({ lineId: line.id, uid: device.uid, label })
        }
      />
      <PatchDialog
        plan={plan}
        universe={line?.universe ?? 1}
        busy={patch.isPending}
        onClose={() => setPlan(null)}
        onConfirm={(confirmed) =>
          line &&
          patch.mutate({
            lineId: line.id,
            uids: confirmed.changes.map((change) => change.device.uid),
            mode: confirmed.mode,
          })
        }
      />
    </div>
  );
}

export const rdmPanel = definePanel({
  id: 'rdm',
  titleKey: 'rdm.panelTitle',
  descriptionKey: 'rdm.panelDescription',
  icon: ListIcon,
  component: RdmPanel,
  permission: 'patch.edit',
  singleton: true,
});
