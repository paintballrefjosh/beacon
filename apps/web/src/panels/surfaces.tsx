import type { Binding } from '@beacon/core';
import { listTemplates } from '@beacon/surfaces';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useClient } from '../api/session.js';
import {
  SurfaceActivityContext,
  surfaceKeys,
  useSurfaceEvents,
  useSurfacePorts,
  useSurfaceStamp,
  useSurfaces,
  useSurfaceTemplates,
} from '../api/surfaces.js';
import {
  bindingDelete,
  surfaceCancelLearn,
  surfaceDelete,
  surfaceLearn,
  surfaceUpdate,
} from '../api/surfaces-contract.js';
import type { SurfaceView } from '../api/surfaces-contract.js';
import { useIgnoreConsole, usePendingConsoles } from '../api/pending-consoles.js';
import { useCommand } from '../api/use-command.js';
import { SurfaceActivity } from '../lib/surface-activity.js';
import { controlFor, describeAction, describeFeedback, describeInput } from '../lib/surfaces.js';
import { useSurfaceSetupRequest } from '../state/surface-setup.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../ui/dialog.js';
import controls from '../ui/controls.module.css';
import { PlusIcon, SlidersIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import { definePanel } from './panel-definition.js';
import { BindingDialog, PresetDialog, SurfaceDialog } from './surfaces-dialogs.js';
import type { SurfacePrefill } from './surfaces-dialogs.js';
import { NetworkMidiSection } from './network-midi.js';
import { ControlMap } from './surfaces-layout.js';
import { TargetPicker } from './surfaces-learn.js';
import styles from './surfaces.module.css';
import type { LearnTarget } from '@beacon/core';

/** A light that blinks whenever the surface sends something. */
function ActivityLight({ surfaceId }: { surfaceId: string }) {
  const { t } = useTranslation();
  const stamp = useSurfaceStamp(surfaceId);
  return (
    <span
      className={styles.light}
      role="img"
      aria-label={t('surfaces.activity')}
      title={t('surfaces.activity')}
      data-testid={`activity-${surfaceId}`}
      data-last-input={stamp}
    >
      {stamp > 0 ? <span key={stamp} className={styles.pulse} /> : null}
    </span>
  );
}

function statusOf(surface: SurfaceView): 'disabled' | 'connected' | 'disconnected' {
  if (!surface.enabled) return 'disabled';
  return surface.status.connected ? 'connected' : 'disconnected';
}

function SurfaceItem(props: { surface: SurfaceView; selected: boolean; onSelect: () => void }) {
  const { surface, selected, onSelect } = props;
  const { t } = useTranslation();
  const state = statusOf(surface);
  const update = useCommand(surfaceUpdate, { invalidate: [surfaceKeys.list] });
  return (
    <li className={styles.item} data-selected={selected} data-testid={`surface-${surface.name}`}>
      <button type="button" className={styles.itemMain} aria-pressed={selected} onClick={onSelect}>
        <span className={styles.itemHead}>
          <ActivityLight surfaceId={surface.id} />
          <strong>{surface.name}</strong>
        </span>
        <span className={styles.itemSub}>
          {surface.kind === 'midi'
            ? (surface.midi?.inputName ?? t('surfaces.kind.midi'))
            : t('surfaces.osc.port', { port: surface.osc?.listenPort ?? 0 })}
          {surface.mtcIn ? ` · ${t('surfaces.mtcBadge')}` : ''}
        </span>
        <span className={styles.status} data-state={state}>
          {t(`surfaces.status.${state}`)}
        </span>
        {state === 'disconnected' && surface.status.error ? (
          <span className={styles.itemError}>{surface.status.error}</span>
        ) : null}
      </button>
      <label className={controls.checkbox}>
        <input
          type="checkbox"
          checked={surface.enabled}
          disabled={update.isPending}
          aria-label={t('surfaces.enabledFor', { name: surface.name })}
          onChange={(event) =>
            update.mutate({ surfaceId: surface.id, enabled: event.target.checked })
          }
        />
        {t('surfaces.enabled')}
      </label>
    </li>
  );
}

function BindingsTable(props: {
  surface: SurfaceView;
  template: ReturnType<typeof listTemplates>[number] | undefined;
  highlighted: ReadonlySet<string>;
  focused: string | null;
  onEdit: (binding: Binding) => void;
  onDelete: (binding: Binding) => void;
}) {
  const { surface, template, highlighted, focused, onEdit, onDelete } = props;
  const { t } = useTranslation();
  const focusRow = useRef<HTMLTableRowElement | null>(null);
  useEffect(() => {
    focusRow.current?.scrollIntoView?.({ block: 'nearest' });
  }, [focused]);

  if (surface.bindings.length === 0) {
    return <div className={panel.empty}>{t('surfaces.bindings.empty')}</div>;
  }
  return (
    <div className={styles.tableWrap}>
      <table className={panel.table} aria-label={t('surfaces.bindings.title')}>
        <thead>
          <tr>
            <th scope="col">{t('surfaces.bindings.control')}</th>
            <th scope="col">{t('surfaces.bindings.action')}</th>
            <th scope="col">{t('surfaces.bindings.behavior')}</th>
            <th scope="col">{t('surfaces.bindings.feedback')}</th>
            <th scope="col">
              <span className="sr-only">{t('common.actions')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {surface.bindings.map((binding) => {
            const control = controlFor(template, binding.input);
            return (
              <tr
                key={binding.id}
                ref={binding.id === focused ? focusRow : null}
                className={highlighted.has(binding.id) ? styles.learnedRow : ''}
                data-highlight={highlighted.has(binding.id) ? 'true' : 'false'}
                data-focused={binding.id === focused}
                data-testid={`binding-${binding.id}`}
              >
                <td>
                  <div>{control?.name ?? describeInput(t, binding.input)}</div>
                  {control ? (
                    <div className={styles.muted}>{describeInput(t, binding.input)}</div>
                  ) : null}
                </td>
                <td>{describeAction(t, binding.command, binding.args)}</td>
                <td>
                  <span className={controls.badge}>
                    {t(`surfaces.behavior.${binding.behavior}`)}
                  </span>
                </td>
                <td className={styles.muted}>
                  {describeFeedback(t, binding.feedback) || t('surfaces.bindings.noFeedback')}
                </td>
                <td>
                  <div className={panel.actions}>
                    <Button onClick={() => onEdit(binding)}>{t('common.edit')}</Button>
                    <Button variant="danger" onClick={() => onDelete(binding)}>
                      {t('common.delete')}
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Pick what a control should do, press Learn, then move the control on the device. */
function LearnSection(props: {
  surface: SurfaceView;
  learning: boolean;
  onLearning: (surfaceId: string | null) => void;
}) {
  const { surface, learning, onLearning } = props;
  const { t } = useTranslation();
  const [target, setTarget] = useState<LearnTarget | null>(null);
  const onTarget = useCallback((next: LearnTarget | null) => setTarget(next), []);
  const start = useCommand(surfaceLearn, { onSuccess: () => onLearning(surface.id) });
  const cancel = useCommand(surfaceCancelLearn, { onSuccess: () => onLearning(null) });
  const canLearn = surface.enabled && surface.status.connected;

  return (
    <section className={panel.section} aria-labelledby="learn-title">
      <h3 id="learn-title" className={panel.sectionTitle}>
        {t('surfaces.learn.title')}
      </h3>
      <p className={styles.note}>{t('surfaces.learn.intro')}</p>
      <TargetPicker onChange={onTarget} />
      {learning ? (
        <div className={styles.waiting} role="status" data-testid="learn-waiting">
          <span className={styles.waitingDot} aria-hidden="true" />
          <strong>{t('surfaces.learn.waiting')}</strong>
          <span className={styles.grow} />
          <Button
            disabled={cancel.isPending}
            onClick={() => cancel.mutate({ surfaceId: surface.id })}
          >
            {t('surfaces.learn.cancel')}
          </Button>
        </div>
      ) : (
        <div className={styles.row}>
          <Button
            variant="primary"
            size="touch"
            disabled={!target || !canLearn || start.isPending}
            onClick={() => target && start.mutate({ surfaceId: surface.id, target })}
          >
            {t('surfaces.learn.start')}
          </Button>
          {!canLearn ? (
            <span className={styles.note}>{t('surfaces.learn.needsConnection')}</span>
          ) : null}
        </div>
      )}
    </section>
  );
}

function SurfaceDetail(props: {
  surface: SurfaceView;
  template: ReturnType<typeof listTemplates>[number] | undefined;
  learning: boolean;
  highlighted: ReadonlySet<string>;
  onLearning: (surfaceId: string | null) => void;
  onEdit: () => void;
  onPreset: () => void;
  onDelete: () => void;
}) {
  const { surface, template, learning, highlighted, onLearning, onEdit, onPreset, onDelete } =
    props;
  const { t } = useTranslation();
  const [focused, setFocused] = useState<string | null>(null);
  const [editing, setEditing] = useState<Binding | null>(null);
  const removeBinding = useCommand(bindingDelete, { invalidate: [surfaceKeys.list] });
  const toast = useToast();

  return (
    <div className={styles.detail} data-testid="surface-detail">
      <div className={styles.detailHead}>
        <div>
          <h2 className={styles.detailTitle}>{surface.name}</h2>
          <p className={styles.note}>
            {template ? template.name : t('surfaces.noTemplate')}
            {template && !template.verified ? ` · ${t('surfaces.unverified')}` : ''}
          </p>
        </div>
        <span className={styles.grow} />
        <Button onClick={onPreset}>{t('surfaces.preset.open')}</Button>
        <Button onClick={onEdit}>{t('common.edit')}</Button>
        <Button variant="danger" onClick={onDelete}>
          {t('common.delete')}
        </Button>
      </div>

      {template ? (
        <ControlMap
          surfaceId={surface.id}
          template={template}
          bindings={surface.bindings}
          highlighted={highlighted}
          onSelect={(binding) => setFocused(binding.id)}
        />
      ) : null}

      <LearnSection surface={surface} learning={learning} onLearning={onLearning} />

      <section className={panel.section} aria-labelledby="bindings-title">
        <h3 id="bindings-title" className={panel.sectionTitle}>
          {t('surfaces.bindings.title')} ({surface.bindings.length})
        </h3>
        <BindingsTable
          surface={surface}
          template={template}
          highlighted={highlighted}
          focused={focused}
          onEdit={setEditing}
          onDelete={(binding) =>
            removeBinding.mutate(
              { bindingId: binding.id },
              {
                onSuccess: () =>
                  toast.push({ kind: 'success', message: t('surfaces.bindings.deleted') }),
              },
            )
          }
        />
      </section>
      <BindingDialog binding={editing} onClose={() => setEditing(null)} />
    </div>
  );
}

/** The devices dismissed from the "not set up" alert, with a way to take that back. */
function IgnoredDevices() {
  const { t } = useTranslation();
  const { ignored } = usePendingConsoles();
  const ports = useSurfacePorts();
  const unignore = useIgnoreConsole();
  if (ignored.length === 0) return null;
  const present = new Set(
    [...(ports.data?.midi.inputs ?? []), ...(ports.data?.midi.outputs ?? [])].map((name) =>
      name
        .replace(/\s+\d+:\d+$/, '')
        .replace(/^\d+-\s*/, '')
        .trim()
        .toLowerCase(),
    ),
  );
  return (
    <section
      className={panel.section}
      aria-labelledby="ignored-devices"
      data-testid="ignored-devices"
    >
      <h3 id="ignored-devices" className={panel.sectionTitle}>
        {t('pendingConsoles.ignoredTitle')}
      </h3>
      <p className={styles.note}>{t('pendingConsoles.ignoredHint')}</p>
      <ul className={styles.list}>
        {ignored.map((device) => (
          <li key={device.id} className={styles.row}>
            <strong>{device.name}</strong>
            <span className={styles.note}>
              {present.has(device.id)
                ? t('pendingConsoles.ignoredPlugged')
                : t('pendingConsoles.ignoredAbsent')}
            </span>
            <span className={styles.grow} />
            <Button
              aria-label={t('pendingConsoles.stopIgnoringLabel', { name: device.name })}
              disabled={unignore.isPending}
              onClick={() => unignore.mutate({ id: device.id, name: device.name, ignored: false })}
            >
              {t('pendingConsoles.stopIgnoring')}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function MidiNotice({
  error,
  refreshing,
  onRefresh,
}: {
  error?: string | undefined;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={styles.warning} role="alert" data-testid="midi-unavailable">
      <strong>{t('surfaces.midiOff.title')}</strong>
      {error ? <code className={styles.errorText}>{error}</code> : null}
      <p className={styles.note}>{t('surfaces.midiOff.explain')}</p>
      <Button disabled={refreshing} onClick={onRefresh}>
        {t('surfaces.midiOff.retry')}
      </Button>
    </div>
  );
}

function SurfacesPanel() {
  const { t } = useTranslation();
  const client = useClient();
  const toast = useToast();
  const surfaces = useSurfaces();
  const ports = useSurfacePorts();
  const templateQuery = useSurfaceTemplates();
  const templates = templateQuery.data ?? listTemplates();
  const [activity] = useState(() => new SurfaceActivity());

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [learning, setLearning] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState(false);
  /** The device the add dialog was opened for (from the top bar's alert). */
  const [prefill, setPrefill] = useState<SurfacePrefill | undefined>(undefined);
  const [editing, setEditing] = useState<SurfaceView | null>(null);
  const [presetFor, setPresetFor] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SurfaceView | null>(null);

  const list = surfaces.data ?? [];
  const selected = list.find((surface) => surface.id === selectedId) ?? list[0];
  const selectedTemplate = templates.find((candidate) => candidate.id === selected?.templateId);
  const presetSurface = list.find((surface) => surface.id === presetFor) ?? null;

  const learningRef = useRef(learning);
  learningRef.current = learning;
  /** Disarm learn on the server (best effort) and forget it here. */
  const stopLearning = useCallback(() => {
    const armed = learningRef.current;
    if (!armed) return;
    setLearning(null);
    void client.command(surfaceCancelLearn, { surfaceId: armed }).catch(() => undefined);
  }, [client]);
  useEffect(() => stopLearning, [stopLearning]);

  useSurfaceEvents(activity, (event) => {
    setHighlighted((current) => new Set(current).add(event.binding.id));
    if (learningRef.current === event.surfaceId) setLearning(null);
    toast.push({ kind: 'success', message: t('surfaces.learn.learned') });
  });

  useSurfaceSetupRequest(
    useCallback((request) => {
      setPrefill(request);
      setAdding(true);
    }, []),
  );

  const select = (id: string) => {
    if (id !== selected?.id) {
      stopLearning();
      setHighlighted(new Set());
    }
    setSelectedId(id);
  };

  const remove = useCommand(surfaceDelete, {
    invalidate: [surfaceKeys.list],
    onSuccess: () => {
      setDeleting(null);
      setSelectedId(null);
    },
  });

  return (
    <SurfaceActivityContext.Provider value={activity}>
      <div className={panel.root}>
        <div className={panel.toolbar}>
          <Button variant="primary" onClick={() => setAdding(true)}>
            <PlusIcon size={16} />
            {t('surfaces.add')}
          </Button>
          <span className={panel.spacer} />
          {list.length > 0 ? (
            <span className={styles.summary} data-testid="surfaces-summary" role="status">
              {t('surfaces.summary', {
                connected: list.filter((surface) => statusOf(surface) === 'connected').length,
                total: list.length,
              })}
            </span>
          ) : null}
        </div>

        {ports.data && !ports.data.midi.available ? (
          <MidiNotice
            error={ports.data.midi.error}
            refreshing={ports.isFetching}
            onRefresh={() => void ports.refetch()}
          />
        ) : null}
        {ports.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
        {ports.data?.midi.available && ports.data.midi.inputs.length === 0 ? (
          <p className={styles.note}>{t('surfaces.noPorts')}</p>
        ) : null}

        {surfaces.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
        {surfaces.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
        {surfaces.data && list.length === 0 ? (
          <div className={panel.empty}>{t('surfaces.empty')}</div>
        ) : null}

        <NetworkMidiSection />
        <IgnoredDevices />

        {list.length > 0 ? (
          <div className={styles.layout}>
            <ul className={styles.list} aria-label={t('surfaces.listLabel')}>
              {list.map((surface) => (
                <SurfaceItem
                  key={surface.id}
                  surface={surface}
                  selected={surface.id === selected?.id}
                  onSelect={() => select(surface.id)}
                />
              ))}
            </ul>
            {selected ? (
              <SurfaceDetail
                key={selected.id}
                surface={selected}
                template={selectedTemplate}
                learning={learning === selected.id}
                highlighted={highlighted}
                onLearning={setLearning}
                onEdit={() => setEditing(selected)}
                onPreset={() => setPresetFor(selected.id)}
                onDelete={() => setDeleting(selected)}
              />
            ) : null}
          </div>
        ) : null}
      </div>

      <SurfaceDialog
        key={adding ? 'add-open' : 'add-closed'}
        open={adding}
        onClose={() => {
          setAdding(false);
          setPrefill(undefined);
        }}
        ports={ports.data}
        templates={templates}
        prefill={prefill}
        onSaved={(saved, created) => {
          setSelectedId(saved.id);
          if (created && saved.templateId) setPresetFor(saved.id);
        }}
      />
      {editing ? (
        <SurfaceDialog
          key={editing.id}
          open
          onClose={() => setEditing(null)}
          ports={ports.data}
          templates={templates}
          surface={editing}
          onSaved={() => undefined}
        />
      ) : null}
      {presetSurface ? (
        <PresetDialog
          key={presetSurface.id}
          open
          onClose={() => setPresetFor(null)}
          surface={presetSurface}
          templates={templates}
          onApplied={(bindings) => {
            setHighlighted(new Set(bindings.map((binding) => binding.id)));
            toast.push({
              kind: 'success',
              message: t('surfaces.preset.applied', { count: bindings.length }),
            });
          }}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && setDeleting(null)}
        title={t('surfaces.delete.title')}
        message={t('surfaces.delete.message', {
          name: deleting?.name ?? '',
          count: deleting?.bindings.length ?? 0,
        })}
        confirmLabel={t('common.delete')}
        danger
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate({ surfaceId: deleting.id })}
      />
    </SurfaceActivityContext.Provider>
  );
}

/**
 * The control surfaces manager: the main panel of the Consoles page (SPEC §10.1). It used to be a
 * section of the Settings window; it keeps its id.
 */
export const surfacesPanel = definePanel({
  id: 'surfaces',
  titleKey: 'surfaces.panelTitle',
  descriptionKey: 'surfaces.panelDescription',
  icon: SlidersIcon,
  component: SurfacesPanel,
  permission: 'surfaces.configure',
  singleton: true,
});
