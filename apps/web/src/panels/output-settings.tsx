import { BeaconError } from '@beacon/core';
import type { ErrorIssue, OutputConfig, OutputTarget, UniverseOutput } from '@beacon/core';
import type { ArtNetNode, NetworkInterface } from '@beacon/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useOutputConfig } from '../api/queries.js';
import { useClient } from '../api/session.js';
import { queryKeys } from '../lib/changes.js';
import { errorMessage } from '../lib/errors.js';
import {
  describeIssues,
  errorsAt,
  formatAddresses,
  issuesByPath,
  newOutput,
  newUniverse,
  nextFreeUniverse,
  parseAddresses,
  sameConfig,
  summarizeOutputs,
  validateDraft,
} from '../lib/output-config.js';
import type { IssueMap, OutputProtocol } from '../lib/output-config.js';
import { Button } from '../ui/button.js';
import { ErrorBanner, Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { SlidersIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { defineSection } from '../settings/section-definition.js';
import { artnetRequests } from '../workspace/artnet-request.js';
import { useReportUnsaved } from '../settings/unsaved.js';
import styles from './output-settings.module.css';

/** A whole-number input that keeps `undefined` for an empty box. */
function OptionalNumber(props: {
  value: number | undefined;
  min: number;
  max: number;
  onChange: (value: number | undefined) => void;
  id?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}) {
  const { value, min, max, onChange, ...rest } = props;
  return (
    <input
      {...rest}
      className={controls.input}
      type="number"
      min={min}
      max={max}
      value={value ?? ''}
      onChange={(event) => {
        const text = event.target.value;
        onChange(text === '' ? undefined : Number(text));
      }}
    />
  );
}

function AddressesInput(props: {
  value: readonly string[];
  onChange: (value: string[]) => void;
  id?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}) {
  const { value, onChange, ...rest } = props;
  const [text, setText] = useState(formatAddresses(value));
  // Follow external changes (revert, node discovery) without fighting the user's typing.
  useEffect(() => {
    setText((current) =>
      formatAddresses(parseAddresses(current)) === formatAddresses(value)
        ? current
        : formatAddresses(value),
    );
  }, [value]);
  return (
    <input
      {...rest}
      className={controls.input}
      value={text}
      placeholder="192.168.1.50, 192.168.1.51"
      spellCheck={false}
      onChange={(event) => {
        setText(event.target.value);
        onChange(parseAddresses(event.target.value));
      }}
    />
  );
}

interface OutputEditorProps {
  output: OutputTarget;
  index: number;
  basePath: (string | number)[];
  issues: IssueMap;
  interfaces: readonly NetworkInterface[];
  /** Art-Net outputs follow node discovery (`artnetDiscovery`). */
  discovery: boolean;
  onChange: (output: OutputTarget) => void;
  onRemove: () => void;
}

function InterfaceSelect(props: {
  value: string | undefined;
  interfaces: readonly NetworkInterface[];
  onChange: (value: string | undefined) => void;
  id?: string;
  'aria-invalid'?: boolean;
  'aria-describedby'?: string;
}) {
  const { t } = useTranslation();
  const { value, interfaces, onChange, ...rest } = props;
  const known =
    value === undefined || interfaces.some((nic) => nic.address === value || nic.name === value);
  return (
    <select
      {...rest}
      className={controls.select}
      value={value ?? ''}
      onChange={(event) => onChange(event.target.value || undefined)}
    >
      <option value="">{t('outputSettings.interfaceDefault')}</option>
      {interfaces.map((nic) => (
        <option key={`${nic.name}-${nic.address}`} value={nic.address}>
          {nic.name} — {nic.address}
          {nic.internal ? ` (${t('outputSettings.loopback')})` : ''}
        </option>
      ))}
      {!known && value ? <option value={value}>{value}</option> : null}
    </select>
  );
}

function OutputEditor({
  output,
  index,
  basePath,
  issues,
  interfaces,
  discovery,
  onChange,
  onRemove,
}: OutputEditorProps) {
  const { t } = useTranslation();
  const err = (field: string) => errorsAt(issues, ...basePath, field);

  const changeProtocol = (protocol: OutputProtocol) => {
    if (output.protocol !== protocol) onChange(newOutput(protocol, output));
  };

  return (
    <fieldset className={styles.output}>
      <legend>{t('outputSettings.outputN', { n: index + 1 })}</legend>
      {output.protocol === 'enttec' ? (
        <>
          <p className={panel.muted}>{t('outputSettings.enttecUnsupported')}</p>
          <div>
            <Button variant="danger" onClick={onRemove}>
              {t('outputSettings.removeOutput')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className={styles.grid}>
            <Field label={t('outputSettings.protocol')}>
              <select
                className={controls.select}
                value={output.protocol}
                onChange={(event) => changeProtocol(event.target.value as OutputProtocol)}
              >
                <option value="sacn">sACN (E1.31)</option>
                <option value="artnet">Art-Net</option>
              </select>
            </Field>

            {output.protocol === 'sacn' ? (
              <Field label={t('outputSettings.mode')} error={err('mode')}>
                <select
                  className={controls.select}
                  value={output.mode}
                  onChange={(event) =>
                    onChange({ ...output, mode: event.target.value as 'multicast' | 'unicast' })
                  }
                >
                  <option value="multicast">{t('outputSettings.multicast')}</option>
                  <option value="unicast">{t('outputSettings.unicast')}</option>
                </select>
              </Field>
            ) : (
              <Field label={t('outputSettings.mode')} error={err('mode')}>
                <select
                  className={controls.select}
                  value={output.mode}
                  onChange={(event) =>
                    onChange({ ...output, mode: event.target.value as 'broadcast' | 'unicast' })
                  }
                >
                  <option value="broadcast">
                    {discovery ? t('outputSettings.automatic') : t('outputSettings.broadcast')}
                  </option>
                  <option value="unicast">{t('outputSettings.unicast')}</option>
                </select>
              </Field>
            )}

            {output.mode === 'unicast' ? (
              <Field
                label={t('outputSettings.unicastAddresses')}
                hint={t('outputSettings.unicastHint')}
                error={err('unicastAddresses')}
                className={styles.wide}
              >
                <AddressesInput
                  value={output.unicastAddresses}
                  onChange={(unicastAddresses) => onChange({ ...output, unicastAddresses })}
                />
              </Field>
            ) : null}

            {output.protocol === 'sacn' ? (
              <>
                <Field label={t('outputSettings.priority')} error={err('priority')}>
                  <OptionalNumber
                    value={output.priority}
                    min={0}
                    max={200}
                    onChange={(priority) => onChange({ ...output, priority: priority ?? 100 })}
                  />
                </Field>
                <Field label={t('outputSettings.sourceName')} error={err('sourceName')}>
                  <input
                    className={controls.input}
                    value={output.sourceName ?? ''}
                    maxLength={63}
                    onChange={(event) =>
                      onChange({
                        ...output,
                        ...(event.target.value
                          ? { sourceName: event.target.value }
                          : { sourceName: undefined }),
                      })
                    }
                  />
                </Field>
                <Field
                  label={t('outputSettings.sacnUniverse')}
                  hint={t('outputSettings.sacnUniverseHint')}
                  error={err('sacnUniverse')}
                >
                  <OptionalNumber
                    value={output.sacnUniverse}
                    min={1}
                    max={63999}
                    onChange={(sacnUniverse) => onChange({ ...output, sacnUniverse })}
                  />
                </Field>
              </>
            ) : (
              <Field
                label={t('outputSettings.portAddress')}
                hint={t('outputSettings.portAddressHint')}
                error={err('portAddress')}
              >
                <OptionalNumber
                  value={output.portAddress}
                  min={0}
                  max={32767}
                  onChange={(portAddress) => onChange({ ...output, portAddress })}
                />
              </Field>
            )}

            {output.mode === 'unicast' ? (
              <Field
                label={t('outputSettings.port')}
                hint={t('outputSettings.portHint')}
                error={err('port')}
              >
                <OptionalNumber
                  value={output.port}
                  min={1}
                  max={65535}
                  onChange={(port) => onChange({ ...output, port })}
                />
              </Field>
            ) : null}

            <Field label={t('outputSettings.interface')} error={err('interface')}>
              <InterfaceSelect
                value={output.interface}
                interfaces={interfaces}
                onChange={(nic) => onChange({ ...output, interface: nic })}
              />
            </Field>
          </div>

          <div className={styles.checks}>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={output.sync}
                onChange={(event) => onChange({ ...output, sync: event.target.checked })}
              />
              {t('outputSettings.sync')}
            </label>
            {output.protocol === 'artnet' && output.mode === 'broadcast' ? (
              <label className={controls.checkbox} title={t('outputSettings.broadcastHint')}>
                <input
                  type="checkbox"
                  checked={output.broadcast}
                  data-testid="artnet-broadcast"
                  onChange={(event) => onChange({ ...output, broadcast: event.target.checked })}
                />
                {t('outputSettings.broadcastAlso')}
              </label>
            ) : null}
            {output.protocol === 'sacn' ? (
              <label className={controls.checkbox}>
                <input
                  type="checkbox"
                  checked={output.previewData}
                  onChange={(event) => onChange({ ...output, previewData: event.target.checked })}
                />
                {t('outputSettings.preview')}
              </label>
            ) : null}
            <span className={panel.spacer} />
            <Button variant="danger" onClick={onRemove}>
              {t('outputSettings.removeOutput')}
            </Button>
          </div>
        </>
      )}
    </fieldset>
  );
}

interface UniverseCardProps {
  universe: UniverseOutput;
  index: number;
  issues: IssueMap;
  interfaces: readonly NetworkInterface[];
  discovery: boolean;
  expanded: boolean;
  onToggle: () => void;
  onChange: (universe: UniverseOutput) => void;
  onRemove: () => void;
}

function UniverseCard(props: UniverseCardProps) {
  const { t } = useTranslation();
  const { universe, index, issues, interfaces, discovery, expanded } = props;
  const { onToggle, onChange, onRemove } = props;
  const path = ['universes', index];
  const panelId = `universe-panel-${index}`;
  const errorsInside = [...issues.keys()].some((key) => key.startsWith(`universes.${index}.`));
  return (
    <li className={`${styles.card} ${errorsInside ? styles.cardError : ''}`}>
      <div className={styles.cardHeader}>
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={onToggle}
        >
          <span className={styles.chevron} aria-hidden="true">
            {expanded ? '▾' : '▸'}
          </span>
          <strong>{t('outputSettings.universeN', { n: universe.universe })}</strong>
          {universe.label ? <span className={panel.muted}>{universe.label}</span> : null}
          <span className={styles.summary}>{summarizeOutputs(universe.outputs)}</span>
        </button>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={universe.enabled}
            onChange={(event) => onChange({ ...universe, enabled: event.target.checked })}
          />
          {t('outputSettings.enabled')}
        </label>
      </div>
      {expanded ? (
        <div id={panelId} className={styles.cardBody}>
          <div className={styles.grid}>
            <Field
              label={t('outputSettings.universeNumber')}
              error={errorsAt(issues, ...path, 'universe')}
            >
              <OptionalNumber
                value={universe.universe}
                min={1}
                max={63999}
                onChange={(value) =>
                  onChange({ ...universe, universe: value ?? universe.universe })
                }
              />
            </Field>
            <Field label={t('outputSettings.label')} error={errorsAt(issues, ...path, 'label')}>
              <input
                className={controls.input}
                value={universe.label ?? ''}
                maxLength={100}
                onChange={(event) =>
                  onChange({
                    ...universe,
                    ...(event.target.value ? { label: event.target.value } : { label: undefined }),
                  })
                }
              />
            </Field>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={universe.keepAlive}
                onChange={(event) => onChange({ ...universe, keepAlive: event.target.checked })}
              />
              {t('outputSettings.keepAlive')}
            </label>
          </div>
          {universe.outputs.map((output, outputIndex) => (
            <OutputEditor
              key={outputIndex}
              output={output}
              index={outputIndex}
              basePath={[...path, 'outputs', outputIndex]}
              issues={issues}
              interfaces={interfaces}
              discovery={discovery}
              onChange={(next) =>
                onChange({
                  ...universe,
                  outputs: universe.outputs.map((o, i) => (i === outputIndex ? next : o)),
                })
              }
              onRemove={() =>
                onChange({
                  ...universe,
                  outputs: universe.outputs.filter((_, i) => i !== outputIndex),
                })
              }
            />
          ))}
          <div className={panel.toolbar}>
            <Button
              onClick={() =>
                onChange({
                  ...universe,
                  outputs: [...universe.outputs, newOutput('sacn', universe.outputs.at(-1))],
                })
              }
            >
              {t('outputSettings.addOutput')}
            </Button>
            <span className={panel.spacer} />
            <Button variant="danger" onClick={onRemove}>
              {t('outputSettings.removeUniverse')}
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function NodeDiscovery(props: {
  interfaces: readonly NetworkInterface[];
  universes: readonly number[];
  onUse: (node: ArtNetNode, universe: number) => void;
}) {
  const { t } = useTranslation();
  const client = useClient();
  const [nic, setNic] = useState<string | undefined>(undefined);
  const [target, setTarget] = useState<number | undefined>(undefined);
  const discover = useMutation({
    mutationFn: () => client.outputNodes(nic ? { interface: nic } : {}),
  });
  const universe = target ?? props.universes[0];
  return (
    <section className={panel.section} aria-labelledby="nodes-title">
      <h2 id="nodes-title" className={panel.sectionTitle}>
        {t('outputSettings.nodes')}
      </h2>
      <div className={panel.toolbar}>
        <Field label={t('outputSettings.interface')}>
          <InterfaceSelect value={nic} interfaces={props.interfaces} onChange={setNic} />
        </Field>
        <Button disabled={discover.isPending} onClick={() => discover.mutate()}>
          {discover.isPending ? t('outputSettings.discovering') : t('outputSettings.discover')}
        </Button>
        <Button
          variant="ghost"
          data-testid="open-artnet-devices"
          onClick={() => artnetRequests.request()}
        >
          {t('outputSettings.artnetDevices')}
        </Button>
        {discover.data && discover.data.length > 0 ? (
          <Field label={t('outputSettings.useForUniverse')}>
            <select
              className={controls.select}
              value={universe ?? ''}
              onChange={(event) => setTarget(Number(event.target.value))}
            >
              {props.universes.map((value) => (
                <option key={value} value={value}>
                  {t('outputSettings.universeN', { n: value })}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
      </div>
      {discover.isError ? <ErrorBanner title={errorMessage(t, discover.error)} /> : null}
      {discover.data && discover.data.length === 0 ? (
        <p className={panel.muted}>{t('outputSettings.noNodes')}</p>
      ) : null}
      {discover.data && discover.data.length > 0 ? (
        <table className={panel.table}>
          <thead>
            <tr>
              <th scope="col">{t('outputSettings.nodeName')}</th>
              <th scope="col">IP</th>
              <th scope="col">{t('outputSettings.nodePorts')}</th>
              <th scope="col">
                <span className="sr-only">{t('common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {discover.data.map((node) => (
              <tr key={`${node.mac}-${node.bindIndex}-${node.ip}`}>
                <td>
                  <strong>{node.shortName || node.longName}</strong>
                  <div className={panel.muted}>{node.longName}</div>
                </td>
                <td className={panel.mono}>{node.ip}</td>
                <td className={panel.mono}>{node.outputPortAddresses.join(', ') || '—'}</td>
                <td>
                  <div className={panel.actions}>
                    <Button
                      disabled={universe === undefined}
                      onClick={() => universe !== undefined && props.onUse(node, universe)}
                    >
                      {t('outputSettings.useNode')}
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </section>
  );
}

function OutputSettingsPanel() {
  const { t } = useTranslation();
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const config = useOutputConfig();
  const interfaces = useQuery({
    queryKey: queryKeys.interfaces,
    queryFn: () => client.outputInterfaces(),
  });
  const [draft, setDraft] = useState<OutputConfig | null>(null);
  const [issues, setIssues] = useState<ErrorIssue[]>([]);
  const [serverError, setServerError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());

  const saved = config.data;
  const dirty = draft !== null && saved !== undefined && !sameConfig(draft, saved);
  useReportUnsaved(dirty);

  // Load the saved configuration into the draft, and follow changes made elsewhere while clean.
  useEffect(() => {
    if (saved && (draft === null || !dirty)) setDraft(structuredClone(saved));
    // `draft` is deliberately not a dependency: only refresh from the server.
  }, [saved]);

  const apply = useMutation({
    mutationFn: (next: OutputConfig) => client.putOutputs(next),
    onSuccess: (result) => {
      setIssues([]);
      setServerError(null);
      queryClient.setQueryData(queryKeys.outputs, result);
      setDraft(structuredClone(result));
      toast.push({ kind: 'success', message: t('outputSettings.applied') });
    },
    onError: (error) => {
      if (BeaconError.is(error) && error.code === 'VALIDATION') {
        setIssues(error.issues ?? [{ path: [], message: error.message }]);
        setServerError(null);
      } else {
        setIssues([]);
        setServerError(errorMessage(t, error));
      }
    },
  });

  if (config.isPending || !draft) return <div className={panel.root}>{t('common.loading')}</div>;
  if (config.isError) return <div className={panel.root}>{t('errors.loadFailed')}</div>;

  const update = (next: OutputConfig) => {
    setDraft(next);
    setIssues([]);
    setServerError(null);
  };
  const setUniverse = (index: number, universe: UniverseOutput) =>
    update({ ...draft, universes: draft.universes.map((u, i) => (i === index ? universe : u)) });
  const toggle = (index: number) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });

  const onApply = () => {
    const problems = validateDraft(draft);
    if (problems.length > 0) {
      setIssues(problems);
      // Open the universes that have problems so the messages are visible.
      setExpanded(
        new Set(problems.map((p) => p.path[1]).filter((v): v is number => typeof v === 'number')),
      );
      return;
    }
    apply.mutate(draft);
  };

  const issueMap = issuesByPath(issues);
  const summary = describeIssues(draft, issues, {
    universe: (n) => t('outputSettings.universeN', { n }),
    output: (n) => t('outputSettings.outputN', { n }),
  });
  const nics = interfaces.data ?? [];

  const setAll = (protocol: OutputProtocol) =>
    update({
      ...draft,
      universes: draft.universes.map((u) => ({ ...u, outputs: [newOutput(protocol)] })),
    });

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        <Field label={t('outputSettings.frameRate')} error={errorsAt(issueMap, 'frameRateHz')}>
          <OptionalNumber
            value={draft.frameRateHz}
            min={1}
            max={44}
            onChange={(value) => update({ ...draft, frameRateHz: value ?? 44 })}
          />
        </Field>
        <span className={panel.spacer} />
        {dirty ? <span className={controls.badge}>{t('outputSettings.unsaved')}</span> : null}
        <Button
          disabled={!dirty || apply.isPending}
          onClick={() => {
            if (saved) update(structuredClone(saved));
          }}
        >
          {t('outputSettings.revert')}
        </Button>
        <Button variant="primary" disabled={apply.isPending} onClick={onApply}>
          {apply.isPending ? t('outputSettings.applying') : t('outputSettings.apply')}
        </Button>
      </div>

      {summary.length > 0 ? (
        <ErrorBanner title={t('outputSettings.invalid')} items={summary} />
      ) : null}
      {serverError ? <ErrorBanner title={serverError} /> : null}

      <section className={panel.section} aria-labelledby="universes-title">
        <h2 id="universes-title" className={panel.sectionTitle}>
          {t('outputSettings.universes')}
        </h2>
        <div className={panel.toolbar}>
          <Button
            onClick={() => {
              const universe = nextFreeUniverse(draft);
              update({ ...draft, universes: [...draft.universes, newUniverse(universe)] });
              setExpanded((current) => new Set(current).add(draft.universes.length));
            }}
          >
            {t('outputSettings.addUniverse')}
          </Button>
          <Button onClick={() => setAll('sacn')}>{t('outputSettings.allSacn')}</Button>
          <Button onClick={() => setAll('artnet')}>{t('outputSettings.allArtnet')}</Button>
        </div>
        {draft.universes.length === 0 ? (
          <div className={panel.empty}>{t('outputSettings.noUniverses')}</div>
        ) : (
          <ul className={styles.list}>
            {draft.universes.map((universe, index) => (
              <UniverseCard
                key={index}
                universe={universe}
                index={index}
                issues={issueMap}
                interfaces={nics}
                discovery={draft.artnetDiscovery}
                expanded={expanded.has(index)}
                onToggle={() => toggle(index)}
                onChange={(next) => setUniverse(index, next)}
                onRemove={() =>
                  update({ ...draft, universes: draft.universes.filter((_, i) => i !== index) })
                }
              />
            ))}
          </ul>
        )}
      </section>

      <section className={panel.section} aria-labelledby="artnet-routing-title">
        <h2 id="artnet-routing-title" className={panel.sectionTitle}>
          {t('outputSettings.artnetRouting')}
        </h2>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={draft.artnetDiscovery}
            aria-describedby="artnet-discovery-hint"
            onChange={(event) => update({ ...draft, artnetDiscovery: event.target.checked })}
          />
          {t('outputSettings.artnetDiscovery')}
        </label>
        <p id="artnet-discovery-hint" className={panel.muted}>
          {t('outputSettings.artnetDiscoveryHint')}
        </p>
      </section>

      <NodeDiscovery
        interfaces={nics}
        universes={draft.universes.map((u) => u.universe)}
        onUse={(node, universe) => {
          const index = draft.universes.findIndex((u) => u.universe === universe);
          const target = draft.universes[index];
          if (!target) return;
          const output: OutputTarget = {
            ...newOutput('artnet'),
            mode: 'unicast',
            unicastAddresses: [node.ip],
          } as OutputTarget;
          setUniverse(index, { ...target, outputs: [...target.outputs, output] });
          setExpanded((current) => new Set(current).add(index));
          toast.push({
            kind: 'info',
            message: t('outputSettings.nodeAdded', { ip: node.ip, universe }),
          });
        }}
      />
    </div>
  );
}

export const outputSettingsSection = defineSection({
  group: 'setup',
  id: 'outputSettings',
  titleKey: 'panels.outputSettings.title',
  descriptionKey: 'panels.outputSettings.description',
  icon: SlidersIcon,
  component: OutputSettingsPanel,
  permission: 'output.configure',
});
