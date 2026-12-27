import {
  PIN_MIN_LENGTH,
  ROLES,
  userCreate,
  userDelete,
  userSetPin,
  userUpdate,
} from '@beacon/core';
import type { Role, User } from '@beacon/core';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { usePinLength, useUsers } from '../api/admin.js';
import { useMe } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { formatDateTime } from '../i18n/format.js';
import { queryKeys } from '../lib/changes.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { UserIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import admin from './admin.module.css';
import { defineSection } from '../settings/section-definition.js';

type Dialog = { kind: 'create' } | { kind: 'pin'; user: User } | { kind: 'delete'; user: User };

/** Why a PIN cannot be used, or `null` when it is fine. Exported for tests. */
export function pinProblem(
  pin: string,
  confirm: string,
  min: number = PIN_MIN_LENGTH,
): 'short' | 'mismatch' | null {
  if (pin.length < min) return 'short';
  return pin === confirm ? null : 'mismatch';
}

function PinFields(props: {
  min: number;
  pin: string;
  confirm: string;
  onPin: (value: string) => void;
  onConfirm: (value: string) => void;
  showErrors: boolean;
}) {
  const { t } = useTranslation();
  const problem = pinProblem(props.pin, props.confirm, props.min);
  return (
    <>
      <Field
        label={t('admin.users.pin')}
        hint={t('admin.users.pinHint', { count: props.min })}
        error={props.showErrors && problem === 'short' ? t('admin.users.pinShort') : undefined}
      >
        <input
          className={controls.input}
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={64}
          value={props.pin}
          onChange={(event) => props.onPin(event.target.value)}
        />
      </Field>
      <Field
        label={t('admin.users.pinConfirm')}
        error={
          props.showErrors && problem === 'mismatch' ? t('admin.users.pinMismatch') : undefined
        }
      >
        <input
          className={controls.input}
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          maxLength={64}
          value={props.confirm}
          onChange={(event) => props.onConfirm(event.target.value)}
        />
      </Field>
    </>
  );
}

function CreateUserDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [name, setName] = useState('');
  const [role, setRole] = useState<Role>('operator');
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [locked, setLocked] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const create = useCommand(userCreate, {
    invalidate: [queryKeys.users],
    onSuccess: (user) => {
      toast.push({ kind: 'success', message: t('admin.users.created', { name: user.name }) });
      reset();
      onClose();
    },
  });

  const reset = () => {
    setName('');
    setRole('operator');
    setPin('');
    setConfirm('');
    setLocked(false);
    setSubmitted(false);
  };
  const nameProblem = name.trim().length === 0;
  const min = usePinLength(role, open);
  const pinIssue = pinProblem(pin, confirm, min);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (nameProblem || pinIssue) return;
    create.mutate({ name: name.trim(), role, pin, ...(locked ? { layoutLocked: true } : {}) });
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          reset();
          onClose();
        }
      }}
      title={t('admin.users.newTitle')}
    >
      <form onSubmit={submit} className={admin.stack} noValidate>
        <Field
          label={t('admin.users.name')}
          error={submitted && nameProblem ? t('admin.users.nameRequired') : undefined}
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
        <Field label={t('admin.users.role')}>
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
        <PinFields
          min={min}
          pin={pin}
          confirm={confirm}
          onPin={setPin}
          onConfirm={setConfirm}
          showErrors={submitted}
        />
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={locked}
            onChange={(event) => setLocked(event.target.checked)}
          />
          {t('admin.users.layoutLocked')}
        </label>
        <p className={admin.note}>{t('admin.users.layoutLockedHint')}</p>
        <div className={admin.row}>
          <span className={admin.grow} />
          <Button
            size="touch"
            onClick={() => {
              reset();
              onClose();
            }}
          >
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={create.isPending}>
            {t('admin.users.create')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function ResetPinDialog({ user, onClose }: { user: User | null; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [pin, setPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const min = usePinLength(user?.role ?? null, user !== null);
  const close = () => {
    setPin('');
    setConfirm('');
    setSubmitted(false);
    onClose();
  };
  const setPinCommand = useCommand(userSetPin, {
    invalidate: [queryKeys.users],
    onSuccess: (updated) => {
      toast.push({ kind: 'success', message: t('admin.users.pinChanged', { name: updated.name }) });
      close();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (!user || pinProblem(pin, confirm, min)) return;
    setPinCommand.mutate({ userId: user.id, pin });
  };
  return (
    <Modal
      open={user !== null}
      onOpenChange={(next) => !next && close()}
      title={t('admin.users.pinTitle', { name: user?.name ?? '' })}
      description={t('admin.users.pinSignsOut')}
    >
      <form onSubmit={submit} className={admin.stack} noValidate>
        <PinFields
          min={min}
          pin={pin}
          confirm={confirm}
          onPin={setPin}
          onConfirm={setConfirm}
          showErrors={submitted}
        />
        <div className={admin.row}>
          <span className={admin.grow} />
          <Button size="touch" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={setPinCommand.isPending}>
            {t('admin.users.setPin')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function UsersPanel() {
  const { t } = useTranslation();
  const me = useMe();
  const toast = useToast();
  const users = useUsers();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const close = () => setDialog(null);

  const update = useCommand(userUpdate, { invalidate: [queryKeys.users] });
  const remove = useCommand(userDelete, {
    invalidate: [queryKeys.users],
    onSuccess: () => {
      const name = dialog?.kind === 'delete' ? dialog.user.name : '';
      close();
      toast.push({ kind: 'success', message: t('admin.users.deleted', { name }) });
    },
  });
  const selfId = me.actor.id;

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        <Button variant="primary" onClick={() => setDialog({ kind: 'create' })}>
          {t('admin.users.new')}
        </Button>
        <span className={panel.spacer} />
        <span className={panel.muted}>
          {users.data ? t('admin.users.count', { count: users.data.length }) : null}
        </span>
      </div>

      <section className={panel.section} aria-labelledby="users-title">
        <h2 id="users-title" className={panel.sectionTitle}>
          {t('admin.users.title')}
        </h2>
        {users.isPending ? <p className={panel.muted}>{t('common.loading')}</p> : null}
        {users.isError ? <p role="alert">{t('errors.loadFailed')}</p> : null}
        {users.data ? (
          <table className={panel.table}>
            <thead>
              <tr>
                <th scope="col">{t('admin.users.name')}</th>
                <th scope="col">{t('admin.users.role')}</th>
                <th scope="col">{t('admin.users.layoutLockedShort')}</th>
                <th scope="col">{t('admin.users.lastLogin')}</th>
                <th scope="col">
                  <span className="sr-only">{t('common.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {users.data.map((user) => {
                const self = user.id === selfId;
                return (
                  <tr key={user.id} data-testid={`user-row-${user.name}`}>
                    <td>
                      <strong>{user.name}</strong>{' '}
                      {self ? (
                        <span className={`${controls.badge} ${controls.badgeAccent}`}>
                          {t('admin.users.you')}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <select
                        className={admin.compactSelect}
                        aria-label={t('admin.users.roleOf', { name: user.name })}
                        value={user.role}
                        disabled={self || update.isPending}
                        title={self ? t('admin.users.cannotDemoteSelf') : undefined}
                        onChange={(event) =>
                          update.mutate({ userId: user.id, role: event.target.value as Role })
                        }
                      >
                        {ROLES.map((role) => (
                          <option key={role} value={role}>
                            {t(`roles.${role}`)}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <label className={controls.checkbox}>
                        <input
                          type="checkbox"
                          aria-label={t('admin.users.layoutLockedOf', { name: user.name })}
                          checked={user.layoutLocked === true}
                          disabled={update.isPending}
                          onChange={(event) =>
                            update.mutate({ userId: user.id, layoutLocked: event.target.checked })
                          }
                        />
                      </label>
                    </td>
                    <td className={admin.mutedCell}>
                      {user.lastLoginAt ? formatDateTime(user.lastLoginAt) : t('admin.users.never')}
                    </td>
                    <td>
                      <div className={panel.actions}>
                        <Button onClick={() => setDialog({ kind: 'pin', user })}>
                          {t('admin.users.resetPin')}
                        </Button>
                        <Button
                          variant="danger"
                          disabled={self}
                          title={self ? t('admin.users.cannotDeleteSelf') : undefined}
                          onClick={() => setDialog({ kind: 'delete', user })}
                        >
                          {t('admin.users.delete')}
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

      <CreateUserDialog open={dialog?.kind === 'create'} onClose={close} />
      <ResetPinDialog user={dialog?.kind === 'pin' ? dialog.user : null} onClose={close} />
      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={(next) => !next && close()}
        title={t('admin.users.deleteTitle')}
        message={t('admin.users.deleteMessage', {
          name: dialog?.kind === 'delete' ? dialog.user.name : '',
        })}
        confirmLabel={t('admin.users.delete')}
        danger
        busy={remove.isPending}
        onConfirm={() => dialog?.kind === 'delete' && remove.mutate({ userId: dialog.user.id })}
      />
    </div>
  );
}

export const adminUsersSection = defineSection({
  group: 'admin',
  id: 'adminUsers',
  titleKey: 'admin.users.panelTitle',
  descriptionKey: 'admin.users.panelDescription',
  icon: UserIcon,
  component: UsersPanel,
  permission: 'users.manage',
});
