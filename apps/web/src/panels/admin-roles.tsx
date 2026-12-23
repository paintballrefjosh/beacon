import {
  ADMIN_LOCKOUT_PROTECTED,
  NEVER_FOR_OPERATORS,
  DEFAULT_ROLE_PERMISSIONS,
  ROLES,
  ROLE_PERMISSIONS,
  effectivePermissions,
  roleSetPermissions,
} from '@beacon/core';
import type { Permission, Role, RolePermissionOverrides } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useRolePermissions } from '../api/admin.js';
import { useMe } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { queryKeys } from '../lib/changes.js';
import { Button } from '../ui/button.js';
import { ConfirmDialog } from '../ui/dialog.js';
import { ShieldIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import admin from './admin.module.css';
import { defineSection } from '../settings/section-definition.js';
import { useReportUnsaved } from '../settings/unsaved.js';

/** Is the permission switched on for `role` once `overrides` are applied? */
export function isGranted(
  role: Role,
  permission: Permission,
  overrides: RolePermissionOverrides,
): boolean {
  return effectivePermissions(role, overrides).includes(permission);
}

/**
 * `overrides` with `permission` of `role` turned on or off. A switch that matches the role's
 * default is not stored as an override at all, so "reset to defaults" is an empty object.
 */
export function withPermission(
  overrides: RolePermissionOverrides,
  role: Role,
  permission: Permission,
  on: boolean,
): RolePermissionOverrides {
  const roleOverrides = { ...overrides[role] };
  if (DEFAULT_ROLE_PERMISSIONS[role].includes(permission) === on) delete roleOverrides[permission];
  else roleOverrides[permission] = on;
  const next = { ...overrides };
  if (Object.keys(roleOverrides).length === 0) delete next[role];
  else next[role] = roleOverrides;
  return next;
}

/** Permissions `role` holds under `before` but not under `after` (what a save would take away). */
export function permissionsRemoved(
  role: Role,
  before: RolePermissionOverrides,
  after: RolePermissionOverrides,
): Permission[] {
  const kept = new Set(effectivePermissions(role, after));
  return effectivePermissions(role, before).filter((permission) => !kept.has(permission));
}

const sameOverrides = (a: RolePermissionOverrides, b: RolePermissionOverrides): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

function RolesPanel() {
  const { t } = useTranslation();
  const me = useMe();
  const toast = useToast();
  const roles = useRolePermissions();
  const saved = roles.data?.overrides;
  const [draft, setDraft] = useState<RolePermissionOverrides | null>(null);
  const [confirmSelf, setConfirmSelf] = useState<Permission[] | null>(null);

  // Start from what the server has; keep the draft while the user is editing.
  useEffect(() => {
    if (saved && draft === null) setDraft(saved);
  }, [saved, draft]);

  const save = useCommand(roleSetPermissions, {
    invalidate: [queryKeys.rolePermissions],
    onSuccess: (result) => {
      setDraft(result.overrides);
      setConfirmSelf(null);
      toast.push({ kind: 'success', message: t('admin.roles.saved') });
    },
  });

  const current = draft ?? saved ?? {};
  const dirty = saved !== undefined && !sameOverrides(current, saved);
  useReportUnsaved(dirty);
  const myRole = me.actor.role;
  const lossForMe = useMemo(
    () =>
      myRole && saved
        ? me.actor.permissions.filter(
            (permission) =>
              permission !== 'programmer.live' &&
              !effectivePermissions(myRole, current).includes(permission),
          )
        : [],
    [myRole, saved, me.actor.permissions, current],
  );

  const submit = () => {
    if (lossForMe.length > 0) setConfirmSelf(lossForMe);
    else save.mutate({ overrides: current });
  };

  if (roles.isPending) {
    return (
      <div className={panel.root}>
        <p className={panel.muted}>{t('common.loading')}</p>
      </div>
    );
  }
  if (roles.isError || !roles.data) {
    return (
      <div className={panel.root}>
        <p role="alert">{t('errors.loadFailed')}</p>
      </div>
    );
  }
  const { defaults } = roles.data;

  return (
    <div className={panel.root}>
      <p className={admin.note}>{t('admin.roles.intro')}</p>
      <div className={panel.toolbar}>
        <Button variant="primary" disabled={!dirty || save.isPending} onClick={submit}>
          {t('admin.roles.save')}
        </Button>
        <Button disabled={!dirty || save.isPending} onClick={() => setDraft(saved ?? {})}>
          {t('admin.roles.discard')}
        </Button>
        <Button
          disabled={save.isPending || Object.keys(current).length === 0}
          onClick={() => setDraft({})}
        >
          {t('admin.roles.reset')}
        </Button>
        <span className={panel.spacer} />
        {dirty ? <span className={panel.muted}>{t('admin.roles.unsaved')}</span> : null}
      </div>
      {lossForMe.length > 0 ? (
        <p className={admin.warning} role="status">
          {t('admin.roles.selfWarning', { role: t(`roles.${myRole ?? 'admin'}`) })}
        </p>
      ) : null}

      <table className={`${panel.table} ${admin.matrix}`} aria-label={t('admin.roles.title')}>
        <thead>
          <tr>
            <th scope="col">{t('admin.roles.permission')}</th>
            {ROLES.map((role) => (
              <th key={role} scope="col">
                {t(`roles.${role}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ROLE_PERMISSIONS.map((permission) => (
            <tr key={permission}>
              <th scope="row">
                <span className={admin.permName}>
                  <span>{t(`admin.roles.perm.${permission}`)}</span>
                  <span className={admin.permKey}>{permission}</span>
                </span>
              </th>
              {ROLES.map((role) => {
                const granted = isGranted(role, permission, current);
                const isDefault = defaults[role].includes(permission);
                const never = role === 'operator' && NEVER_FOR_OPERATORS.includes(permission);
                const protectedCell =
                  never || (role === 'admin' && ADMIN_LOCKOUT_PROTECTED.includes(permission));
                return (
                  <td
                    key={role}
                    className={`${admin.cell} ${granted !== isDefault ? admin.changed : ''}`}
                  >
                    <input
                      type="checkbox"
                      aria-label={t('admin.roles.cell', {
                        role: t(`roles.${role}`),
                        permission: t(`admin.roles.perm.${permission}`),
                      })}
                      checked={granted}
                      disabled={protectedCell || save.isPending}
                      title={
                        protectedCell
                          ? t(never ? 'admin.roles.neverOperator' : 'admin.roles.protected')
                          : undefined
                      }
                      onChange={(event) =>
                        setDraft(withPermission(current, role, permission, event.target.checked))
                      }
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className={admin.note}>{t('admin.roles.legend')}</p>

      <ConfirmDialog
        open={confirmSelf !== null}
        onOpenChange={(next) => !next && setConfirmSelf(null)}
        title={t('admin.roles.selfTitle')}
        message={t('admin.roles.selfMessage', {
          role: t(`roles.${myRole ?? 'admin'}`),
          permissions: (confirmSelf ?? []).map((permission) => permission).join(', '),
        })}
        confirmLabel={t('admin.roles.saveAnyway')}
        danger
        busy={save.isPending}
        onConfirm={() => save.mutate({ overrides: current })}
      />
    </div>
  );
}

export const adminRolesSection = defineSection({
  group: 'admin',
  id: 'adminRoles',
  titleKey: 'admin.roles.panelTitle',
  descriptionKey: 'admin.roles.panelDescription',
  icon: ShieldIcon,
  component: RolesPanel,
  permission: 'users.manage',
});
