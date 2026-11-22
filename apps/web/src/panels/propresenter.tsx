import type { ProPresenterConnectionView, ProPresenterTrigger } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  propresenterTriggerDelete,
  propresenterTriggerReorder,
  propresenterTriggerUpdate,
  proPresenterKeys,
  useProPresenterConnections,
  useProPresenterFeed,
  useProPresenterTriggers,
} from '../api/propresenter.js';
import type { FiredInfo, LiveSlide } from '../api/propresenter.js';
import { useCuelists } from '../api/program.js';
import { useCommand } from '../api/use-command.js';
import { formatTimeSeconds } from '../i18n/format.js';
import { firedErrorText, livePosition, summarizeTrigger } from '../lib/propresenter.js';
import type { RuleForm, SummaryNames } from '../lib/propresenter.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog } from '../ui/dialog.js';
import { ListIcon, PlusIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { defineSection } from '../settings/section-definition.js';
import { RuleEditorDialog } from './propresenter-rule-editor.js';
import { RuleSummary } from './propresenter-summary.js';
import styles from './propresenter.module.css';

// ---- live monitor --------------------------------------------------------------------------

function MonitorCard(props: {
  connection: ProPresenterConnectionView;
  live: LiveSlide | undefined;
  canCreate: boolean;
  onCreate: () => void;
}) {
  const { connection, live, canCreate, onCreate } = props;
  const { t } = useTranslation();
  const { status } = connection;
  const position = livePosition(connection, live);
  const hasSlide = position.presentation !== null && position.slideIndex !== null;
  const detail = position.slide;
  const detailText = detail
    ? [detail.group, detail.label, detail.text].filter((part) => part !== '').join(' · ')
    : '';
  return (
    <div className={styles.monitorCard} data-testid={`monitor-${connection.name}`}>
      <span className={styles.dot} data-state={status.state} aria-hidden="true" />
      <div className={styles.monitorMain}>
        <strong>{connection.name}</strong>
        {status.state === 'connected' ? (
          position.presentation ? (
            <>
              <span className={styles.monitorSlide} data-testid={`monitor-now-${connection.name}`}>
                {position.presentation.name}
                {position.slideIndex !== null
                  ? ` · ${t('propresenter.monitor.slide', { number: position.slideIndex + 1 })}`
                  : ''}
              </span>
              {detailText ? <span className={styles.muted}>{detailText}</span> : null}
            </>
          ) : (
            <span className={styles.muted}>{t('propresenter.monitor.nothingActive')}</span>
          )
        ) : (
          <span className={styles.state} data-state={status.state}>
            {t(`propresenter.status.${status.state}`)}
            {status.error ? ` · ${status.error}` : ''}
          </span>
        )}
      </div>
      <Button disabled={!canCreate || !hasSlide} onClick={onCreate}>
        {t('propresenter.monitor.createRule')}
      </Button>
    </div>
  );
}

// ---- rules ---------------------------------------------------------------------------------

function FiredIndicator({ trigger, fired }: { trigger: ProPresenterTrigger; fired?: FiredInfo }) {
  const { t } = useTranslation();
  if (!fired) {
    return (
      <span className={styles.fired} data-state="none" data-testid={`fired-${trigger.id}`}>
        <span className={styles.firedLight} aria-hidden="true" />
        {t('propresenter.fired.never')}
      </span>
    );
  }
  const time = formatTimeSeconds(fired.at);
  return (
    <span
      className={styles.fired}
      data-state={fired.ok ? 'ok' : 'failed'}
      data-at={fired.at}
      data-testid={`fired-${trigger.id}`}
      role={fired.ok ? undefined : 'alert'}
    >
      <span key={fired.at} className={styles.firedLight} aria-hidden="true" />
      {fired.ok
        ? t('propresenter.fired.ok', { time })
        : t('propresenter.fired.failed', {
            time,
            reason: firedErrorText(t, fired.error ?? 'UNKNOWN'),
          })}
    </span>
  );
}

function RuleItem(props: {
  trigger: ProPresenterTrigger;
  position: number;
  count: number;
  names: SummaryNames;
  fired: FiredInfo | undefined;
  onMove: (direction: -1 | 1) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { trigger, position, count, names, fired, onMove, onEdit, onDelete } = props;
  const { t } = useTranslation();
  const update = useCommand(propresenterTriggerUpdate, { invalidate: [proPresenterKeys.triggers] });
  const parts = summarizeTrigger(t, trigger, names);
  return (
    <li className={styles.rule} data-enabled={trigger.enabled} data-testid={`rule-${trigger.id}`}>
      <div className={styles.order}>
        <Button
          aria-label={t('propresenter.rules.moveUp')}
          title={t('propresenter.rules.moveUp')}
          disabled={position === 0}
          onClick={() => onMove(-1)}
        >
          {'↑'}
        </Button>
        <span
          className={styles.position}
          aria-label={t('propresenter.rules.position', { n: position + 1 })}
        >
          {position + 1}
        </span>
        <Button
          aria-label={t('propresenter.rules.moveDown')}
          title={t('propresenter.rules.moveDown')}
          disabled={position === count - 1}
          onClick={() => onMove(1)}
        >
          {'↓'}
        </Button>
      </div>
      <div className={styles.ruleBody}>
        {trigger.name ? <span className={styles.ruleName}>{trigger.name}</span> : null}
        <p className={styles.summary} data-testid={`summary-${trigger.id}`}>
          <RuleSummary parts={parts} />
        </p>
        <FiredIndicator trigger={trigger} {...(fired ? { fired } : {})} />
      </div>
      <div className={styles.ruleSide}>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={trigger.enabled}
            disabled={update.isPending}
            aria-label={t('propresenter.rules.enabledFor', { n: position + 1 })}
            onChange={(e) => update.mutate({ triggerId: trigger.id, enabled: e.target.checked })}
          />
          {t('propresenter.rules.enabled')}
        </label>
        <label className={controls.checkbox} title={t('propresenter.editor.continueHint')}>
          <input
            type="checkbox"
            checked={trigger.continue === true}
            disabled={update.isPending}
            aria-label={t('propresenter.rules.continueFor', { n: position + 1 })}
            onChange={(e) =>
              update.mutate({ triggerId: trigger.id, continue: e.target.checked ? true : null })
            }
          />
          {t('propresenter.rules.continue')}
        </label>
        <Button onClick={onEdit}>{t('common.edit')}</Button>
        <Button variant="danger" onClick={onDelete}>
          {t('common.delete')}
        </Button>
      </div>
    </li>
  );
}

type Editor =
  { kind: 'add'; initial?: Partial<RuleForm> } | { kind: 'edit'; trigger: ProPresenterTrigger };

function ProPresenterPanel() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const feed = useProPresenterFeed();
  const connections = useProPresenterConnections();
  const triggers = useProPresenterTriggers();
  const cuelists = useCuelists();
  const [editor, setEditor] = useState<Editor | null>(null);
  const [editorKey, setEditorKey] = useState(0);
  const [deleting, setDeleting] = useState<ProPresenterTrigger | null>(null);

  const connectionList = useMemo(() => connections.data ?? [], [connections.data]);
  const cuelistList = useMemo(() => cuelists.data ?? [], [cuelists.data]);
  const rules = triggers.data ?? [];

  const names = useMemo<SummaryNames>(
    () => ({
      connection: (id) => connectionList.find((c) => c.id === id)?.name,
      cuelist: (number) => cuelistList.find((list) => list.number === number)?.name,
      presentation: (uuid) =>
        connectionList.find((c) => c.status.presentation?.uuid === uuid)?.status.presentation?.name,
    }),
    [connectionList, cuelistList],
  );

  const reorder = useCommand(propresenterTriggerReorder, {
    onSuccess: (ordered) => queryClient.setQueryData(proPresenterKeys.triggers, ordered),
  });
  const remove = useCommand(propresenterTriggerDelete, {
    invalidate: [proPresenterKeys.triggers],
    onSuccess: () => setDeleting(null),
  });

  const move = (from: number, direction: -1 | 1) => {
    const to = from + direction;
    if (to < 0 || to >= rules.length) return;
    const next = [...rules];
    const [item] = next.splice(from, 1);
    if (!item) return;
    next.splice(to, 0, item);
    // Show the new order at once; the server's answer (or a refetch after a failure) settles it.
    queryClient.setQueryData(proPresenterKeys.triggers, next);
    reorder.mutate(
      { triggerIds: next.map((rule) => rule.id) },
      {
        onError: () => void queryClient.invalidateQueries({ queryKey: proPresenterKeys.triggers }),
      },
    );
  };

  const open = (next: Editor) => {
    setEditorKey((key) => key + 1);
    setEditor(next);
  };

  const fromCurrent = (connection: ProPresenterConnectionView): Partial<RuleForm> => {
    const { presentation, slideIndex } = livePosition(connection, feed.slides[connection.id]);
    return {
      event: 'slide',
      actionKind: 'run',
      ...(presentation
        ? {
            presentationMode: 'name' as const,
            presentationName: presentation.name,
            presentationUuid: presentation.uuid,
          }
        : {}),
      ...(slideIndex !== null ? { slideNumber: String(slideIndex + 1) } : {}),
    };
  };

  return (
    <div className={panel.root}>
      <section aria-label={t('propresenter.monitor.title')}>
        {connections.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
        {connections.data && connectionList.length === 0 ? (
          <div className={panel.empty}>{t('propresenter.monitor.noConnections')}</div>
        ) : null}
        <div className={styles.monitor} data-testid="pp-monitor">
          {connectionList.map((connection) => (
            <MonitorCard
              key={connection.id}
              connection={connection}
              live={feed.slides[connection.id]}
              canCreate={connection.status.state === 'connected'}
              onCreate={() => open({ kind: 'add', initial: fromCurrent(connection) })}
            />
          ))}
        </div>
      </section>

      <div className={panel.toolbar}>
        <Button variant="primary" onClick={() => open({ kind: 'add' })}>
          <PlusIcon size={16} />
          {t('propresenter.rules.add')}
        </Button>
        <span className={panel.spacer} />
        <span className={styles.note}>{t('propresenter.rules.orderHint')}</span>
      </div>

      {triggers.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
      {triggers.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
      {triggers.data && rules.length === 0 ? (
        <div className={panel.empty}>{t('propresenter.rules.empty')}</div>
      ) : null}
      {rules.length > 0 ? (
        <ol className={styles.rules} aria-label={t('propresenter.rules.title')}>
          {rules.map((rule, index) => (
            <RuleItem
              key={rule.id}
              trigger={rule}
              position={index}
              count={rules.length}
              names={names}
              fired={feed.fired[rule.id]}
              onMove={(direction) => move(index, direction)}
              onEdit={() => open({ kind: 'edit', trigger: rule })}
              onDelete={() => setDeleting(rule)}
            />
          ))}
        </ol>
      ) : null}

      {editor ? (
        <RuleEditorDialog
          key={editorKey}
          open
          onClose={() => setEditor(null)}
          trigger={editor.kind === 'edit' ? editor.trigger : undefined}
          initial={editor.kind === 'add' ? editor.initial : undefined}
          connections={connectionList}
          cuelists={cuelistList}
          names={names}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && setDeleting(null)}
        title={t('propresenter.rules.deleteTitle')}
        message={t('propresenter.rules.deleteMessage')}
        confirmLabel={t('common.delete')}
        danger
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate({ triggerId: deleting.id })}
      />
    </div>
  );
}

export const proPresenterSection = defineSection({
  group: 'setup',
  id: 'propresenter',
  titleKey: 'propresenter.panelTitle',
  descriptionKey: 'propresenter.panelDescription',
  icon: ListIcon,
  component: ProPresenterPanel,
  permission: 'program.edit',
});
