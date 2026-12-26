import { PERMISSIONS, ROLES, tokenCreate, tokenRevoke } from '@beacon/core';
import type { ApiToken, Permission, Role } from '@beacon/core';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useTokens } from '../api/admin.js';
import { useCan, useMe } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { formatDateTime } from '../i18n/format.js';
import { queryKeys } from '../lib/changes.js';
import { copyText } from '../lib/clipboard.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { KeyIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import admin from './admin.module.css';
import { ConnectAiDialog } from './connect-ai-dialog.js';
import { defineSection } from '../settings/section-definition.js';

export type TokenState = 'active' | 'revoked' | 'expired';

/** Is the token usable, revoked or past its expiry? Exported for tests. */
export function tokenState(token: ApiToken, now: number = Date.now()): TokenState {
  if (token.revokedAt) return 'revoked';
  if (token.expiresAt && Date.parse(token.expiresAt) <= now) return 'expired';
  return 'active';
}

/** The end of a calendar day (local time) as an ISO timestamp, from a `YYYY-MM-DD` input. */
export function endOfDayIso(date: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const end = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59);
  return Number.isNaN(end.getTime()) ? null : end.toISOString();
}

type Access = 'role' | 'custom';

function CreateTokenDialog(props: {
  open: boolean;
  onClose: () => void;
  onCreated: (name: string, secret: string) => void;
}) {
  const { open, onClose, onCreated } = props;
  const { t } = useTranslation();
  const me = useMe();
  const [name, setName] = useState('');
  const [access, setAccess] = useState<Access>('role');
  const [role, setRole] = useState<Role>('operator');
  const [chosen, setChosen] = useState<ReadonlySet<Permission>>(new Set());
  const [expires, setExpires] = useState('');
  const [submitted, setSubmitted] = useState(false);

  // A token can only be given permissions its creator holds.
  const grantable = PERMISSIONS.filter((permission) => me.actor.permissions.includes(permission));

  const reset = () => {
    setName('');
    setAccess('role');
    setRole('operator');
    setChosen(new Set());
    setExpires('');
    setSubmitted(false);
  };
  const close = () => {
    reset();
    onClose();
  };

  const create = useCommand(tokenCreate, {
    invalidate: [queryKeys.tokens],
    onSuccess: (result) => {
      reset();
      onCreated(result.token.name, result.secret);
    },
  });

  const expiresIso = expires ? endOfDayIso(expires) : null;
  const expiryProblem =
    expires !== '' && (expiresIso === null || Date.parse(expiresIso) <= Date.now());
  const nameProblem = name.trim().length === 0;
  const permissionProblem = access === 'custom' && chosen.size === 0;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (nameProblem || expiryProblem || permissionProblem) return;
    create.mutate({
      name: name.trim(),
      ...(access === 'role' ? { role } : { permissions: [...chosen] }),
      ...(expiresIso ? { expiresAt: expiresIso } : {}),
    });
  };

  const toggle = (permission: Permission, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(permission);
      else next.delete(permission);
      return next;
    });

  return (
    <Modal
      open={open}
      onOpenChange={(next) => !next && close()}
      title={t('admin.tokens.newTitle')}
      wide
    >
      <form onSubmit={submit} className={admin.stack} noValidate>
        <Field
          label={t('admin.tokens.name')}
          hint={t('admin.tokens.nameHint')}
          error={submitted && nameProblem ? t('admin.tokens.nameRequired') : undefined}
        >
          <input
            className={controls.input}
            value={name}
            autoFocus
            maxLength={200}
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>

        <div role="radiogroup" aria-label={t('admin.tokens.access')} className={admin.row}>
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="token-access"
              checked={access === 'role'}
              onChange={() => setAccess('role')}
            />
            {t('admin.tokens.accessRole')}
          </label>
          <label className={controls.checkbox}>
            <input
              type="radio"
              name="token-access"
              checked={access === 'custom'}
              onChange={() => setAccess('custom')}
            />
            {t('admin.tokens.accessCustom')}
          </label>
        </div>

        {access === 'role' ? (
          <Field label={t('admin.tokens.role')}>
            <select
              className={controls.select}
              value={role}
              onChange={(event) => setRole(event.target.value as Role)}
            >
              {ROLES.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {t(`roles.${candidate}`)}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <fieldset className={admin.stack}>
            <legend className={controls.label}>{t('admin.tokens.permissions')}</legend>
            <div className={admin.permissionList}>
              {grantable.map((permission) => (
                <label key={permission} className={controls.checkbox}>
                  <input
                    type="checkbox"
                    checked={chosen.has(permission)}
                    onChange={(event) => toggle(permission, event.target.checked)}
                  />
                  <span>{permission}</span>
                </label>
              ))}
            </div>
            {submitted && permissionProblem ? (
              <span className={controls.error} role="alert">
                {t('admin.tokens.permissionsRequired')}
              </span>
            ) : null}
          </fieldset>
        )}

        <Field
          label={t('admin.tokens.expires')}
          hint={t('admin.tokens.expiresHint')}
          error={submitted && expiryProblem ? t('admin.tokens.expiresPast') : undefined}
        >
          <input
            className={controls.input}
            type="date"
            value={expires}
            onChange={(event) => setExpires(event.target.value)}
          />
        </Field>

        <div className={admin.row}>
          <span className={admin.grow} />
          <Button size="touch" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={create.isPending}>
            {t('admin.tokens.create')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** The one-time secret. It lives only in this component's state and is gone when closed. */
function SecretDialog(props: {
  secret: { name: string; value: string } | null;
  onClose: () => void;
}) {
  const { secret, onClose } = props;
  const { t } = useTranslation();
  const toast = useToast();
  const copy = async () => {
    if (!secret) return;
    const ok = await copyText(secret.value);
    toast.push({
      kind: ok ? 'success' : 'warning',
      message: ok ? t('admin.tokens.copied') : t('admin.tokens.copyFailed'),
    });
  };
  return (
    <Modal
      open={secret !== null}
      onOpenChange={(next) => !next && onClose()}
      title={t('admin.tokens.secretTitle', { name: secret?.name ?? '' })}
      onEscapeKeyDown={(event) => event.preventDefault()}
      footer={
        <>
          <Button size="touch" onClick={() => void copy()}>
            {t('admin.tokens.copy')}
          </Button>
          <Button size="touch" variant="primary" onClick={onClose}>
            {t('admin.tokens.secretDone')}
          </Button>
        </>
      }
    >
      <div className={admin.stack}>
        <p className={admin.warning} role="alert">
          {t('admin.tokens.secretWarning')}
        </p>
        <code className={admin.secret} data-testid="token-secret">
          {secret?.value}
        </code>
        <p className={admin.note}>{t('admin.tokens.secretUsage')}</p>
      </div>
    </Modal>
  );
}

function TokensPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const tokens = useTokens();
  const [creating, setCreating] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const toast = useToast();
  const revoke = useCommand(tokenRevoke, {
    invalidate: [queryKeys.tokens, queryKeys.apps],
    onSuccess: (revoked) => {
      setRevoking(null);
      toast.push({ kind: 'success', message: t('admin.tokens.revoked', { name: revoked.name }) });
    },
  });

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        {can('integrations.manage') ? (
          <Button variant="primary" onClick={() => setCreating(true)}>
            {t('admin.tokens.new')}
          </Button>
        ) : null}
        {can('integrations.manage') ? (
          <Button onClick={() => setConnecting(true)}>{t('connectAi.open')}</Button>
        ) : null}
        <span className={panel.spacer} />
      </div>
      <p className={admin.note}>{t('admin.tokens.intro')}</p>

      <section className={panel.section} aria-labelledby="tokens-title">
        <h2 id="tokens-title" className={panel.sectionTitle}>
          {t('admin.tokens.title')}
        </h2>
        {tokens.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
        {tokens.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
        {tokens.data && tokens.data.length === 0 ? (
          <div className={panel.empty}>{t('admin.tokens.empty')}</div>
        ) : null}
        {tokens.data && tokens.data.length > 0 ? (
          <table className={panel.table}>
            <thead>
              <tr>
                <th scope="col">{t('admin.tokens.name')}</th>
                <th scope="col">{t('admin.tokens.access')}</th>
                <th scope="col">{t('admin.tokens.created')}</th>
                <th scope="col">{t('admin.tokens.expires')}</th>
                <th scope="col">{t('admin.tokens.lastUsed')}</th>
                <th scope="col">{t('admin.tokens.status')}</th>
                <th scope="col">
                  <span className="sr-only">{t('common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {tokens.data.map((token) => {
                const state = tokenState(token);
                return (
                  <tr key={token.id} data-testid={`token-row-${token.name}`}>
                    <td>
                      <strong>{token.name}</strong>
                    </td>
                    <td>
                      {token.role
                        ? t(`roles.${token.role}`)
                        : t('admin.tokens.customCount', { count: token.permissions?.length ?? 0 })}
                    </td>
                    <td className={admin.mutedCell}>{formatDateTime(token.createdAt)}</td>
                    <td className={admin.mutedCell}>
                      {token.expiresAt ? formatDateTime(token.expiresAt) : t('admin.tokens.never')}
                    </td>
                    <td className={admin.mutedCell}>
                      {token.lastUsedAt
                        ? formatDateTime(token.lastUsedAt)
                        : t('admin.tokens.neverUsed')}
                    </td>
                    <td className={state === 'active' ? admin.statusOk : admin.statusBad}>
                      {t(`admin.tokens.state.${state}`)}
                    </td>
                    <td>
                      <div className={panel.actions}>
                        <Button
                          variant="danger"
                          disabled={state === 'revoked'}
                          onClick={() => setRevoking(token)}
                        >
                          {t('admin.tokens.revoke')}
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : null}
      </section>

      <CreateTokenDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(name, value) => {
          setCreating(false);
          setSecret({ name, value });
        }}
      />
      <SecretDialog secret={secret} onClose={() => setSecret(null)} />
      <ConnectAiDialog open={connecting} onOpenChange={setConnecting} />
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(next) => !next && setRevoking(null)}
        title={t('admin.tokens.revokeTitle')}
        message={t('admin.tokens.revokeMessage', { name: revoking?.name ?? '' })}
        confirmLabel={t('admin.tokens.revoke')}
        danger
        busy={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate({ tokenId: revoking.id })}
      />
    </div>
  );
}

export const adminTokensSection = defineSection({
  group: 'admin',
  id: 'adminTokens',
  titleKey: 'admin.tokens.panelTitle',
  descriptionKey: 'admin.tokens.panelDescription',
  icon: KeyIcon,
  component: TokensPanel,
  permission: 'integrations.manage',
});
