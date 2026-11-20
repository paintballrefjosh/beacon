import type { ProPresenterConnectionView } from '@beacon/core';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  propresenterCreate,
  propresenterDelete,
  propresenterUpdate,
  proPresenterKeys,
  useProPresenterConnections,
  useProPresenterFeed,
} from '../../api/propresenter.js';
import type { LiveSlide } from '../../api/propresenter.js';
import { useCommand } from '../../api/use-command.js';
import { formatTimeSeconds } from '../../i18n/format.js';
import { livePosition } from '../../lib/propresenter.js';
import { connectionProblems } from '../../lib/propresenter-connection.js';
import type { ConnectionForm, ConnectionProblems } from '../../lib/propresenter-connection.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../../ui/dialog.js';
import { Field } from '../../ui/field.js';
import { PlusIcon } from '../../ui/icons.js';
import panel from '../../ui/panel.module.css';
import styles from '../propresenter.module.css';

function ConnectionDialog(props: {
  connection?: ProPresenterConnectionView | undefined;
  onClose: () => void;
}) {
  const { connection, onClose } = props;
  const { t } = useTranslation();
  const editing = connection !== undefined;
  const [form, setForm] = useState<ConnectionForm>({
    name: connection?.name ?? '',
    host: connection?.host ?? '',
    port: connection ? String(connection.port) : '',
    enabled: connection?.enabled ?? true,
    pollFallback: connection?.pollFallback ?? true,
    fireOnConnect: connection?.fireOnConnect ?? false,
  });
  const [submitted, setSubmitted] = useState(false);
  const patch = (changes: Partial<ConnectionForm>) => setForm({ ...form, ...changes });

  const create = useCommand(propresenterCreate, {
    invalidate: [proPresenterKeys.connections],
    onSuccess: onClose,
  });
  const update = useCommand(propresenterUpdate, {
    invalidate: [proPresenterKeys.connections],
    onSuccess: onClose,
  });
  const result = connectionProblems(form);
  const problems: ConnectionProblems = result.ok ? {} : result.problems;
  const shown = (key: 'name' | 'host' | 'port'): string | undefined => {
    const problem = submitted ? problems[key] : undefined;
    return problem ? t(`propresenter.connections.errors.${problem}`) : undefined;
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!result.ok) return;
    if (connection) {
      update.mutate({ connectionId: connection.id, ...result.value });
    } else {
      create.mutate(result.value);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(next) => !next && onClose()}
      title={
        editing ? t('propresenter.connections.editTitle') : t('propresenter.connections.addTitle')
      }
      wide
    >
      <form onSubmit={submit} noValidate className={styles.form}>
        <p className={styles.note}>{t('propresenter.connections.help')}</p>
        <div className={styles.formGrid}>
          <Field label={t('propresenter.connections.name')} error={shown('name')}>
            <input
              className={controls.input}
              value={form.name}
              maxLength={200}
              autoComplete="off"
              onChange={(e) => patch({ name: e.target.value })}
            />
          </Field>
          <Field
            label={t('propresenter.connections.host')}
            hint={t('propresenter.connections.hostHint')}
            error={shown('host')}
          >
            <input
              className={controls.input}
              value={form.host}
              maxLength={255}
              spellCheck={false}
              autoComplete="off"
              placeholder="192.168.1.20"
              onChange={(e) => patch({ host: e.target.value })}
            />
          </Field>
          <Field
            label={t('propresenter.connections.port')}
            hint={t('propresenter.connections.portHint')}
            error={shown('port')}
          >
            <input
              className={controls.input}
              type="number"
              min={1}
              max={65535}
              value={form.port}
              placeholder="50001"
              onChange={(e) => patch({ port: e.target.value })}
            />
          </Field>
        </div>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />
          {t('propresenter.connections.enabled')}
        </label>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={form.pollFallback}
            onChange={(e) => patch({ pollFallback: e.target.checked })}
          />
          {t('propresenter.connections.pollFallback')}
        </label>
        <span className={styles.note}>{t('propresenter.connections.pollFallbackHint')}</span>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={form.fireOnConnect}
            onChange={(e) => patch({ fireOnConnect: e.target.checked })}
          />
          {t('propresenter.connections.fireOnConnect')}
        </label>
        {form.fireOnConnect ? (
          <p className={styles.warning} role="note" data-testid="fire-on-connect-warning">
            {t('propresenter.connections.fireOnConnectWarning')}
          </p>
        ) : (
          <span className={styles.note}>{t('propresenter.connections.fireOnConnectHint')}</span>
        )}
        <div className={styles.row}>
          <span className={styles.grow} />
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={create.isPending || update.isPending}>
            {editing ? t('common.save') : t('propresenter.connections.add')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function ConnectionItem(props: {
  connection: ProPresenterConnectionView;
  live: LiveSlide | undefined;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { connection, live, onEdit, onDelete } = props;
  const { t } = useTranslation();
  const { status } = connection;
  const position = livePosition(connection, live);
  const update = useCommand(propresenterUpdate, { invalidate: [proPresenterKeys.connections] });
  return (
    <li className={styles.connection} data-testid={`pp-connection-${connection.name}`}>
      <div className={styles.connectionMain}>
        <div className={styles.connectionHead}>
          <span className={styles.dot} data-state={status.state} aria-hidden="true" />
          <strong>{connection.name}</strong>
          <span className={styles.state} data-state={status.state} data-testid="pp-state">
            {t(`propresenter.status.${status.state}`)}
          </span>
          {status.state === 'connected' && status.mode ? (
            <span className={controls.badge} data-testid="pp-mode">
              {t(`propresenter.status.mode.${status.mode}`)}
            </span>
          ) : null}
        </div>
        <div className={styles.facts}>
          <span className={styles.mono}>
            {connection.host}:{connection.port}
          </span>
          {status.version ? (
            <span>{t('propresenter.status.version', { version: status.version })}</span>
          ) : null}
          {status.state === 'connected' ? (
            position.presentation ? (
              <span data-testid="pp-now">
                {position.presentation.name}
                {position.slideIndex !== null
                  ? ` · ${t('propresenter.monitor.slide', { number: position.slideIndex + 1 })}`
                  : ''}
              </span>
            ) : (
              <span>{t('propresenter.monitor.nothingActive')}</span>
            )
          ) : null}
          <span data-testid="pp-last-event">
            {position.lastEventAt !== null
              ? t('propresenter.status.lastEvent', {
                  time: formatTimeSeconds(position.lastEventAt),
                })
              : t('propresenter.status.noEvents')}
          </span>
        </div>
        {status.error && status.state !== 'connected' ? (
          <span className={styles.errorText} role="status" data-testid="pp-error">
            {status.error}
          </span>
        ) : null}
      </div>
      <label className={controls.checkbox}>
        <input
          type="checkbox"
          checked={connection.enabled}
          disabled={update.isPending}
          aria-label={t('propresenter.connections.enabledFor', { name: connection.name })}
          onChange={(e) =>
            update.mutate({ connectionId: connection.id, enabled: e.target.checked })
          }
        />
        {t('propresenter.connections.enabledShort')}
      </label>
      <Button onClick={onEdit}>{t('common.edit')}</Button>
      <Button variant="danger" onClick={onDelete}>
        {t('common.delete')}
      </Button>
    </li>
  );
}

/** Integrations > ProPresenter: the machines Beacon follows, with their live status. */
export function ProPresenterConnections() {
  const { t } = useTranslation();
  const feed = useProPresenterFeed();
  const connections = useProPresenterConnections();
  const [dialog, setDialog] = useState<{ connection?: ProPresenterConnectionView } | null>(null);
  const [deleting, setDeleting] = useState<ProPresenterConnectionView | null>(null);
  const remove = useCommand(propresenterDelete, {
    invalidate: [proPresenterKeys.connections],
    onSuccess: () => setDeleting(null),
  });
  const list = connections.data ?? [];

  return (
    <section className={panel.section} aria-labelledby="pp-connections-title">
      <div className={panel.toolbar}>
        <h3 id="pp-connections-title" className={panel.sectionTitle}>
          {t('propresenter.connections.title')}
        </h3>
        <span className={panel.spacer} />
        <Button variant="primary" onClick={() => setDialog({})}>
          <PlusIcon size={16} />
          {t('propresenter.connections.add')}
        </Button>
      </div>
      <p className={styles.note}>{t('propresenter.connections.intro')}</p>
      {connections.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
      {connections.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
      {connections.data && list.length === 0 ? (
        <div className={panel.empty}>{t('propresenter.connections.empty')}</div>
      ) : null}
      {list.length > 0 ? (
        <ul className={styles.connections} aria-label={t('propresenter.connections.title')}>
          {list.map((connection) => (
            <ConnectionItem
              key={connection.id}
              connection={connection}
              live={feed.slides[connection.id]}
              onEdit={() => setDialog({ connection })}
              onDelete={() => setDeleting(connection)}
            />
          ))}
        </ul>
      ) : null}
      {dialog ? (
        <ConnectionDialog
          key={dialog.connection?.id ?? 'new'}
          connection={dialog.connection}
          onClose={() => setDialog(null)}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(next) => !next && setDeleting(null)}
        title={t('propresenter.connections.deleteTitle')}
        message={t('propresenter.connections.deleteMessage', { name: deleting?.name ?? '' })}
        confirmLabel={t('common.delete')}
        danger
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate({ connectionId: deleting.id })}
      />
    </section>
  );
}
