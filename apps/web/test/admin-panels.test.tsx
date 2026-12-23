import { DEFAULT_ROLE_PERMISSIONS, ROLES, ROLE_PERMISSIONS } from '@beacon/core';
import type { Permission, Role } from '@beacon/core';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adminAuditSection,
  auditFiltersFrom,
  EMPTY_AUDIT_FORM,
} from '../src/panels/admin-audit.js';
import {
  adminRolesSection,
  isGranted,
  permissionsRemoved,
  withPermission,
} from '../src/panels/admin-roles.js';
import {
  adminSettingsSection,
  buildSettingsPatch,
  draftFrom,
} from '../src/panels/admin-settings.js';
import { adminTokensSection, endOfDayIso, tokenState } from '../src/panels/admin-tokens.js';
import { adminUsersSection, pinProblem } from '../src/panels/admin-users.js';
import { availableSections } from '../src/settings/registry.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

const AT = '2026-03-01T10:00:00.000Z';

const user = (id: string, name: string, role: Role, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  role,
  disabled: false,
  createdAt: AT,
  ...extra,
});

function rolePermissions(overrides: Record<string, Record<string, boolean>> = {}) {
  const effective: Record<string, Permission[]> = {};
  for (const role of ROLES) {
    const set = new Set<Permission>(DEFAULT_ROLE_PERMISSIONS[role]);
    for (const [permission, on] of Object.entries(overrides[role] ?? {})) {
      if (on) set.add(permission as Permission);
      else set.delete(permission as Permission);
    }
    effective[role] = [...set];
  }
  const defaults = Object.fromEntries(
    ROLES.map((role) => [role, [...DEFAULT_ROLE_PERMISSIONS[role]]]),
  );
  return { overrides, defaults, effective };
}

const SETTINGS = {
  'network.host': '127.0.0.1',
  'network.port': 8080,
  'network.https': false,
  'presets.unlink': 'type',
  'startup.mode': 'on-open',
  'venue.createHouseLook': true,
  'playback.backTimeSec': null,
  'playback.snapAt': 0,
  'playback.restoreHouseReleaseSec': 1,
  'playback.confirmReleaseAll': true,
  'playback.confirmRestoreHouse': false,
  showLock: false,
  showLockedBy: null,
  currentShowId: null,
};

function program(): FakeProgram {
  const p = new FakeProgram();
  p.users = [
    user('user-admin', 'Admin', 'admin'),
    user('u-sarah', 'Sarah', 'operator', { lastLoginAt: AT }),
    user('u-pat', 'Pat', 'operator', { layoutLocked: true }),
  ];
  p.rolePermissions = rolePermissions();
  p.adminSettings = structuredClone(SETTINGS);
  return p;
}

describe('Admin screens are gated by permission, not by role name', () => {
  const can = (held: Permission[]) => (permission: Permission | null) =>
    permission === null || held.includes(permission);

  it('declare the permission they need', () => {
    expect(adminUsersSection.permission).toBe('users.manage');
    expect(adminRolesSection.permission).toBe('users.manage');
    expect(adminTokensSection.permission).toBe('integrations.manage');
    expect(adminSettingsSection.permission).toBe('system.settings');
    expect(adminAuditSection.permission).toBe('users.manage');
  });

  it('are offered only to holders of that permission', () => {
    const ids = (held: Permission[]) => availableSections(can(held)).map((p) => p.id);
    expect(ids([...DEFAULT_ROLE_PERMISSIONS.operator])).not.toEqual(
      expect.arrayContaining(['adminUsers']),
    );
    // A custom role (or a re-permissioned Programmer) with just one permission gets just that panel.
    expect(ids(['integrations.manage'])).toContain('adminTokens');
    expect(ids(['integrations.manage'])).not.toContain('adminUsers');
    expect(ids(['users.manage'])).toEqual(
      expect.arrayContaining(['adminUsers', 'adminRoles', 'adminAudit']),
    );
    expect(ids(['system.settings'])).toContain('adminSettings');
    expect(ids([...DEFAULT_ROLE_PERMISSIONS.admin])).toEqual(
      expect.arrayContaining([
        'adminUsers',
        'adminRoles',
        'adminTokens',
        'adminSettings',
        'adminAudit',
      ]),
    );
  });
});

describe('HTTPS settings', () => {
  const ServerSettings = adminSettingsSection.component;

  it('saves the switch, and shows the certificate to trust', async () => {
    const p = program();
    p.tls = { active: true, ownCertificate: false, fingerprint: 'AB:CD', error: null };
    p.on('settings.update', (input) => ({ ...p.adminSettings, ...input }));
    const ui = userEvent.setup();
    renderProgram(<ServerSettings />, { program: p });
    await ui.click(await screen.findByLabelText('Use HTTPS on the network'));
    expect(screen.getByRole('status')).toHaveTextContent(/restart/i);
    expect(await screen.findByText('AB:CD')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download certificate' })).toHaveAttribute(
      'href',
      '/api/v1/tls/ca.crt',
    );
    await ui.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() =>
      expect(p.callsOf('settings.update')[0]?.input).toEqual({ 'network.https': true }),
    );
  });
});

describe('Users panel', () => {
  const Users = adminUsersSection.component;

  it('lists users with role, layout lock and last sign-in; marks you', async () => {
    renderProgram(<Users />, { program: program() });
    const sarah = await screen.findByTestId('user-row-Sarah');
    expect(within(sarah).getByLabelText('Role of Sarah')).toHaveValue('operator');
    expect(within(sarah).getByLabelText('Layout locked for Sarah')).not.toBeChecked();
    expect(
      within(screen.getByTestId('user-row-Pat')).getByLabelText('Layout locked for Pat'),
    ).toBeChecked();
    const self = screen.getByTestId('user-row-Admin');
    expect(self).toHaveTextContent('You');
    expect(within(self).getByLabelText('Role of Admin')).toBeDisabled();
    expect(within(self).getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(screen.getByText('3 users')).toBeInTheDocument();
  });

  it('validates a new user, then sends user.create with the layout lock', async () => {
    const p = program();
    p.on('user.create', (input) => user('u-tess', String(input['name']), input['role'] as Role));
    const ui = userEvent.setup();
    renderProgram(<Users />, { program: p });
    await ui.click(await screen.findByRole('button', { name: 'New user' }));
    const dialog = await screen.findByRole('dialog', { name: 'New user' });

    await ui.click(within(dialog).getByRole('button', { name: 'Create user' }));
    expect(within(dialog).getByText('Enter a name.')).toBeInTheDocument();
    expect(within(dialog).getByText('The PIN is too short.')).toBeInTheDocument();
    expect(p.callsOf('user.create')).toHaveLength(0);

    await ui.type(within(dialog).getByLabelText('Name'), 'Tess');
    await ui.selectOptions(within(dialog).getByLabelText('Role'), 'programmer');
    await ui.type(within(dialog).getByLabelText('PIN'), '4321');
    await ui.type(within(dialog).getByLabelText('Repeat PIN'), '4320');
    await ui.click(within(dialog).getByRole('button', { name: 'Create user' }));
    expect(within(dialog).getByText('The PINs do not match.')).toBeInTheDocument();
    expect(p.callsOf('user.create')).toHaveLength(0);

    await ui.clear(within(dialog).getByLabelText('Repeat PIN'));
    await ui.type(within(dialog).getByLabelText('Repeat PIN'), '4321');
    await ui.click(within(dialog).getByLabelText("Lock this user's layout"));
    await ui.click(within(dialog).getByRole('button', { name: 'Create user' }));
    await waitFor(() => expect(p.callsOf('user.create')).toHaveLength(1));
    expect(p.callsOf('user.create')[0]?.input).toEqual({
      name: 'Tess',
      role: 'programmer',
      pin: '4321',
      layoutLocked: true,
    });
    expect(await screen.findByText('User Tess created.')).toBeInTheDocument();
  });

  it('changes a role and the layout lock with user.update', async () => {
    const p = program();
    p.on('user.update', (input) => ({ ...(p.users[1] as object), ...input }));
    const ui = userEvent.setup();
    renderProgram(<Users />, { program: p });
    const sarah = await screen.findByTestId('user-row-Sarah');
    await ui.selectOptions(within(sarah).getByLabelText('Role of Sarah'), 'programmer');
    await waitFor(() => expect(p.callsOf('user.update')).toHaveLength(1));
    expect(p.callsOf('user.update')[0]?.input).toEqual({ userId: 'u-sarah', role: 'programmer' });
    await ui.click(within(sarah).getByLabelText('Layout locked for Sarah'));
    await waitFor(() => expect(p.callsOf('user.update')).toHaveLength(2));
    expect(p.callsOf('user.update')[1]?.input).toEqual({ userId: 'u-sarah', layoutLocked: true });
  });

  it('resets a PIN and deletes after confirmation', async () => {
    const p = program();
    p.on('user.setPin', () => p.users[1]);
    p.on('user.delete', () => ({}));
    const ui = userEvent.setup();
    renderProgram(<Users />, { program: p });
    const sarah = await screen.findByTestId('user-row-Sarah');

    await ui.click(within(sarah).getByRole('button', { name: 'Reset PIN' }));
    const pinDialog = await screen.findByRole('dialog', { name: 'Reset PIN for Sarah' });
    await ui.type(within(pinDialog).getByLabelText('PIN'), '9');
    await ui.click(within(pinDialog).getByRole('button', { name: 'Set PIN' }));
    expect(within(pinDialog).getByText('The PIN is too short.')).toBeInTheDocument();
    await ui.type(within(pinDialog).getByLabelText('PIN'), '876');
    await ui.type(within(pinDialog).getByLabelText('Repeat PIN'), '9876');
    await ui.click(within(pinDialog).getByRole('button', { name: 'Set PIN' }));
    await waitFor(() => expect(p.callsOf('user.setPin')).toHaveLength(1));
    expect(p.callsOf('user.setPin')[0]?.input).toEqual({ userId: 'u-sarah', pin: '9876' });

    await ui.click(within(sarah).getByRole('button', { name: 'Delete' }));
    const confirm = await screen.findByRole('dialog', { name: 'Delete user?' });
    expect(p.callsOf('user.delete')).toHaveLength(0);
    await ui.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(p.callsOf('user.delete')).toHaveLength(1));
    expect(p.callsOf('user.delete')[0]?.input).toEqual({ userId: 'u-sarah' });
  });

  it('pinProblem checks length first, then the repeat', () => {
    expect(pinProblem('12', '12')).toBe('short');
    expect(pinProblem('1234', '1235')).toBe('mismatch');
    expect(pinProblem('1234', '1234')).toBeNull();
  });
});

describe('Role permissions panel', () => {
  const Roles = adminRolesSection.component;

  it('computes grants, overrides and what a save would remove', () => {
    expect(isGranted('operator', 'rdm.view', {})).toBe(true);
    expect(isGranted('operator', 'rdm.view', { operator: { 'rdm.view': false } })).toBe(false);
    expect(withPermission({}, 'operator', 'rdm.view', false)).toEqual({
      operator: { 'rdm.view': false },
    });
    // Back to the default: no override is stored.
    expect(
      withPermission({ operator: { 'rdm.view': false } }, 'operator', 'rdm.view', true),
    ).toEqual({});
    expect(permissionsRemoved('operator', {}, { operator: { 'rdm.view': false } })).toEqual([
      'rdm.view',
    ]);
    expect(permissionsRemoved('operator', { operator: { 'rdm.view': false } }, {})).toEqual([]);
  });

  it('shows the matrix with the defaults ticked', async () => {
    renderProgram(<Roles />, { program: program() });
    expect(
      await screen.findByLabelText('Operator: GO, Back, release, masters, blackout'),
    ).toBeChecked();
    expect(screen.getByLabelText('Operator: Patch fixtures and edit the venue')).not.toBeChecked();
    // Admin keeps Users and Server settings whatever is saved.
    expect(screen.getByLabelText('Admin: Users, roles and permissions')).toBeDisabled();
    expect(screen.getByLabelText('Admin: Server settings and network')).toBeDisabled();
    expect(screen.getByLabelText('Admin: Patch fixtures and edit the venue')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('saves the changed cells as overrides through role.setPermissions', async () => {
    const p = program();
    p.on('role.setPermissions', (input) => rolePermissions(input['overrides'] as never));
    const ui = userEvent.setup();
    renderProgram(<Roles />, { program: p });
    await ui.click(await screen.findByLabelText('Operator: View RDM devices and sensors'));
    await ui.click(screen.getByLabelText('Editor: Patch fixtures and edit the venue'));
    await ui.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(p.callsOf('role.setPermissions')).toHaveLength(1));
    expect(p.callsOf('role.setPermissions')[0]?.input).toEqual({
      overrides: {
        operator: { 'rdm.view': false },
        programmer: { 'patch.edit': true },
      },
    });
    expect(await screen.findByText('Role permissions saved.')).toBeInTheDocument();
  });

  it('discards edits without saving, and resets everything to the defaults', async () => {
    const p = program();
    p.rolePermissions = rolePermissions({ operator: { 'rdm.view': false } });
    p.on('role.setPermissions', (input) => rolePermissions(input['overrides'] as never));
    const ui = userEvent.setup();
    renderProgram(<Roles />, { program: p });
    const rdm = await screen.findByLabelText('Operator: View RDM devices and sensors');
    expect(rdm).not.toBeChecked();
    await ui.click(screen.getByLabelText('Operator: Patch fixtures and edit the venue'));
    await ui.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByLabelText('Operator: Patch fixtures and edit the venue')).not.toBeChecked();
    expect(p.callsOf('role.setPermissions')).toHaveLength(0);

    await ui.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    await ui.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(p.callsOf('role.setPermissions')).toHaveLength(1));
    expect(p.callsOf('role.setPermissions')[0]?.input).toEqual({ overrides: {} });
  });

  it("asks before taking permissions away from the signed-in user's own role", async () => {
    const p = program();
    p.on('role.setPermissions', (input) => rolePermissions(input['overrides'] as never));
    const ui = userEvent.setup();
    renderProgram(<Roles />, { program: p });
    await ui.click(await screen.findByLabelText('Admin: Edit their own layouts'));
    expect(screen.getByRole('status')).toHaveTextContent('remove permissions from your own role');
    await ui.click(screen.getByRole('button', { name: 'Save changes' }));
    const confirm = await screen.findByRole('dialog', { name: 'Remove your own permissions?' });
    expect(confirm).toHaveTextContent('layout.edit');
    expect(p.callsOf('role.setPermissions')).toHaveLength(0);
    await ui.click(within(confirm).getByRole('button', { name: 'Save anyway' }));
    await waitFor(() => expect(p.callsOf('role.setPermissions')).toHaveLength(1));
  });

  it('covers every permission a role can have', async () => {
    renderProgram(<Roles />, { program: program() });
    await screen.findByRole('table', { name: 'Role permissions' });
    expect(screen.getAllByRole('row')).toHaveLength(ROLE_PERMISSIONS.length + 1);
    // Editing is one permission: Live has no switch of its own.
    expect(screen.queryByText('programmer.live')).toBeNull();
  });
});

describe('API tokens panel', () => {
  const Tokens = adminTokensSection.component;
  const token = (name: string, extra: Record<string, unknown> = {}) => ({
    id: `t-${name}`,
    name,
    role: 'operator',
    createdBy: 'user-admin',
    createdAt: AT,
    ...extra,
  });

  it('tells active, revoked and expired tokens apart', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z');
    expect(tokenState(token('a') as never, now)).toBe('active');
    expect(tokenState(token('a', { revokedAt: AT }) as never, now)).toBe('revoked');
    expect(tokenState(token('a', { expiresAt: '2026-05-01T00:00:00.000Z' }) as never, now)).toBe(
      'expired',
    );
    expect(tokenState(token('a', { expiresAt: '2026-07-01T00:00:00.000Z' }) as never, now)).toBe(
      'active',
    );
    expect(endOfDayIso('nonsense')).toBeNull();
    expect(new Date(endOfDayIso('2026-07-01') ?? '').getHours()).toBe(23);
  });

  it('lists tokens with their state and access', async () => {
    const p = program();
    p.tokens = [
      token('Companion'),
      token('Old', { revokedAt: AT }),
      token('Custom', { role: null, permissions: ['show.view', 'playback.run'] }),
    ];
    renderProgram(<Tokens />, { program: p });
    expect(await screen.findByTestId('token-row-Companion')).toHaveTextContent('Active');
    expect(screen.getByTestId('token-row-Old')).toHaveTextContent('Revoked');
    expect(screen.getByTestId('token-row-Custom')).toHaveTextContent('2 permissions');
    expect(
      within(screen.getByTestId('token-row-Old')).getByRole('button', { name: 'Revoke' }),
    ).toBeDisabled();
  });

  it('validates, creates, and shows the secret once with a copy button and a warning', async () => {
    const p = program();
    p.on('token.create', (input) => ({
      token: token(String(input['name'])),
      secret: 'bcn_secret_value_123456',
    }));
    const ui = userEvent.setup({ writeToClipboard: false });
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderProgram(<Tokens />, { program: p });
    await ui.click(await screen.findByRole('button', { name: 'New token' }));
    const dialog = await screen.findByRole('dialog', { name: 'New API token' });

    await ui.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(within(dialog).getByText('Enter a name.')).toBeInTheDocument();
    await ui.type(within(dialog).getByLabelText('Name'), 'Companion');
    await ui.click(within(dialog).getByRole('radio', { name: 'Chosen permissions' }));
    await ui.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(within(dialog).getByText('Choose at least one permission.')).toBeInTheDocument();
    await ui.click(within(dialog).getByLabelText('playback.run'));
    await ui.click(within(dialog).getByLabelText('show.view'));
    fireEvent.change(within(dialog).getByLabelText('Expires'), { target: { value: '2020-01-01' } });
    await ui.click(within(dialog).getByRole('button', { name: 'Create token' }));
    expect(within(dialog).getByText('Choose a date in the future.')).toBeInTheDocument();
    expect(p.callsOf('token.create')).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText('Expires'), { target: { value: '' } });
    await ui.click(within(dialog).getByRole('button', { name: 'Create token' }));

    await waitFor(() => expect(p.callsOf('token.create')).toHaveLength(1));
    const input = p.callsOf('token.create')[0]?.input as { permissions: string[]; name: string };
    expect(input.name).toBe('Companion');
    expect([...input.permissions].sort()).toEqual(['playback.run', 'show.view']);
    expect(input).not.toHaveProperty('role');

    const secret = await screen.findByRole('dialog', { name: /Token "Companion" created/ });
    expect(within(secret).getByRole('alert')).toHaveTextContent('shown only once');
    expect(within(secret).getByTestId('token-secret')).toHaveTextContent('bcn_secret_value_123456');
    await ui.click(within(secret).getByRole('button', { name: 'Copy secret' }));
    expect(writeText).toHaveBeenCalledWith('bcn_secret_value_123456');
    expect(await screen.findByText('Secret copied.')).toBeInTheDocument();

    await ui.click(within(secret).getByRole('button', { name: 'I have saved it' }));
    await waitFor(() => expect(screen.queryByTestId('token-secret')).toBeNull());
    expect(document.body.textContent).not.toContain('bcn_secret_value_123456');
  });

  it('revokes after confirmation', async () => {
    const p = program();
    p.tokens = [token('Companion')];
    p.on('token.revoke', () => ({}));
    const ui = userEvent.setup();
    renderProgram(<Tokens />, { program: p });
    await ui.click(
      within(await screen.findByTestId('token-row-Companion')).getByRole('button', {
        name: 'Revoke',
      }),
    );
    const confirm = await screen.findByRole('dialog', { name: 'Revoke token?' });
    expect(p.callsOf('token.revoke')).toHaveLength(0);
    await ui.click(within(confirm).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(p.callsOf('token.revoke')).toHaveLength(1));
    expect(p.callsOf('token.revoke')[0]?.input).toEqual({ tokenId: 't-Companion' });
  });
});

describe('Settings panel', () => {
  const Settings = adminSettingsSection.component;

  it('builds a patch of just the changed fields and rejects bad values', () => {
    const base = SETTINGS as never;
    const draft = draftFrom(base);
    expect(buildSettingsPatch(draft, base)).toEqual({ patch: {}, errors: {} });
    expect(
      buildSettingsPatch(
        { ...draft, confirmReleaseAll: false, backTimeEnabled: true, backTime: '3' },
        base,
      ).patch,
    ).toEqual({ 'playback.confirmReleaseAll': false, 'playback.backTimeSec': 3 });
    expect(buildSettingsPatch({ ...draft, restoreHouseReleaseSec: '4000' }, base).errors).toEqual({
      restoreHouseReleaseSec: 'range',
    });
    expect(
      buildSettingsPatch({ ...draft, backTimeEnabled: true, backTime: '' }, base).errors,
    ).toEqual({ backTime: 'required' });
    expect(buildSettingsPatch({ ...draft, port: '70000', host: ' ' }, base).errors).toEqual({
      port: 'range',
      host: 'required',
    });
  });

  it('builds the Auto-save and restore point patch and checks the numbers', () => {
    const base = SETTINGS as never;
    const draft = draftFrom(base);
    // Missing keys read as the defaults.
    expect(draft).toMatchObject({
      autosaveEnabled: true,
      autosaveIntervalEnabled: true,
      autosaveIntervalMinutes: '30',
      autosaveOnlyIfChanged: true,
      autosaveChangesEnabled: false,
      autosaveChanges: '50',
      autosaveKeep: '48',
      restoreShowLock: true,
      restoreShowLockOnlyIfChanged: true,
      restoreService: true,
      restoreServiceIdleHours: '2',
      restorePco: true,
    });
    expect(
      buildSettingsPatch(
        {
          ...draft,
          autosaveChangesEnabled: true,
          autosaveChanges: '5',
          autosaveIntervalMinutes: '1440',
          autosaveKeep: '500',
          restoreShowLockOnlyIfChanged: false,
          restoreServiceIdleHours: '24',
          restorePco: false,
        },
        base,
      ).patch,
    ).toEqual({
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
      'autosave.intervalMinutes': 1440,
      'autosave.keep': 500,
      'restorePoints.showLock.onlyIfChanged': false,
      'restorePoints.service.idleHours': 24,
      'restorePoints.pco.enabled': false,
    });
    expect(
      buildSettingsPatch(
        {
          ...draft,
          autosaveIntervalMinutes: '4',
          autosaveChangesEnabled: true,
          autosaveChanges: '10001',
          autosaveKeep: '',
          restoreServiceIdleHours: '25',
        },
        base,
      ).errors,
    ).toEqual({
      autosaveIntervalMinutes: 'range',
      autosaveChanges: 'range',
      autosaveKeep: 'required',
      restoreServiceIdleHours: 'range',
    });
    // A number whose switch is off is not checked, and nothing is saved for it.
    const off = buildSettingsPatch(
      {
        ...draft,
        autosaveIntervalEnabled: false,
        autosaveIntervalMinutes: '1',
        autosaveChanges: 'x',
        restoreService: false,
        restoreServiceIdleHours: '',
      },
      base,
    );
    expect(off.errors).toEqual({});
    expect(off.patch).toEqual({
      'autosave.intervalEnabled': false,
      'restorePoints.service.enabled': false,
    });
  });

  it('shows the Auto-save and Restore points groups and reports errors inline', async () => {
    const p = program();
    p.on('settings.update', (input) => ({ ...SETTINGS, ...input }));
    const ui = userEvent.setup();
    renderProgram(<Settings />, { program: p });
    const autosave = await screen.findByRole('region', { name: 'Auto-save' });
    const restore = screen.getByRole('region', { name: 'Restore points' });
    expect(within(autosave).getByLabelText('Take automatic snapshots')).toBeChecked();
    expect(within(autosave).getByLabelText('Every (minutes)')).toHaveValue(30);
    expect(within(autosave).getByLabelText('After (changes)')).toBeDisabled();
    expect(within(autosave).getByLabelText('Keep the last (Auto-saves)')).toHaveValue(48);
    expect(within(restore).getByLabelText('When Show Lock is turned on')).toBeChecked();
    expect(within(restore).getByLabelText('Only if something changed')).toBeChecked();
    expect(within(restore).getByLabelText('Before a Planning Center import')).toBeChecked();

    // The master switch covers Auto-save only.
    await ui.click(within(autosave).getByLabelText('Take automatic snapshots'));
    expect(within(autosave).getByLabelText('Every (minutes)')).toBeDisabled();
    expect(within(restore).getByLabelText('When Show Lock is turned on')).toBeEnabled();
    await ui.click(within(autosave).getByLabelText('Take automatic snapshots'));

    await ui.click(within(autosave).getByLabelText('Auto-save after a number of changes'));
    const changes = within(autosave).getByLabelText('After (changes)');
    await ui.clear(changes);
    await ui.type(changes, '3');
    await ui.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(screen.getByText('Use a whole number from 5 to 10000.')).toBeInTheDocument();
    expect(p.callsOf('settings.update')).toHaveLength(0);
    await ui.clear(changes);
    await ui.type(changes, '5');
    await ui.click(within(restore).getByLabelText('At the start of a service'));
    await ui.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(p.callsOf('settings.update')).toHaveLength(1));
    expect(p.callsOf('settings.update')[0]?.input).toEqual({
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
      'restorePoints.service.enabled': false,
    });
  });

  it('loads the settings and sends only what changed with settings.update', async () => {
    const p = program();
    p.on('settings.update', (input) => ({ ...SETTINGS, ...input }));
    const ui = userEvent.setup();
    renderProgram(<Settings />, { program: p });
    const confirmAll = await screen.findByLabelText('Ask before Release All');
    expect(confirmAll).toBeChecked();
    expect(screen.getByLabelText('Ask before Restore House Look')).not.toBeChecked();
    expect(screen.getByLabelText('Listen address')).toHaveValue('127.0.0.1');

    await ui.click(confirmAll);
    const release = screen.getByLabelText('House look release time (seconds)');
    await ui.clear(release);
    await ui.type(release, '4000');
    await ui.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(screen.getByText('Use 0 to 3600 seconds.')).toBeInTheDocument();
    expect(p.callsOf('settings.update')).toHaveLength(0);

    await ui.clear(release);
    await ui.type(release, '2.5');
    await ui.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(p.callsOf('settings.update')).toHaveLength(1));
    expect(p.callsOf('settings.update')[0]?.input).toEqual({
      'playback.confirmReleaseAll': false,
      'playback.restoreHouseReleaseSec': 2.5,
    });
    expect(await screen.findByText('Settings saved.')).toBeInTheDocument();
  });
});

describe('Audit log panel', () => {
  const Audit = adminAuditSection.component;
  const entry = (n: number, command = 'cuelist.go', extra: Record<string, unknown> = {}) => ({
    id: `e${n}`,
    at: new Date(Date.parse(AT) - n * 1000).toISOString(),
    actor: { kind: 'user', id: 'u-pat', displayName: 'Pat', role: 'operator', via: 'ui' },
    command,
    category: 'playback',
    input: { cuelistId: 'cl-1' },
    ok: true,
    durationMs: 12,
    ...extra,
  });

  let observers: { callback: IntersectionObserverCallback }[] = [];
  beforeEach(() => {
    observers = [];
    class Fake {
      constructor(callback: IntersectionObserverCallback) {
        observers.push({ callback });
      }
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    }
    vi.stubGlobal('IntersectionObserver', Fake);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('maps the filter form to a server query', () => {
    expect(auditFiltersFrom(EMPTY_AUDIT_FORM)).toEqual({});
    expect(
      auditFiltersFrom({
        ...EMPTY_AUDIT_FORM,
        actor: ' Pat ',
        category: 'playback',
        via: 'ui',
        ok: 'false',
      }),
    ).toEqual({ actor: 'Pat', category: 'playback', via: 'ui', ok: false });
  });

  it('lists entries, newest first, and opens the input of one', async () => {
    const p = program();
    p.auditPages = [
      {
        entries: [
          entry(1),
          entry(2, 'user.create', { category: 'admin', input: { name: 'X', pin: '[redacted]' } }),
        ],
        nextCursor: null,
      },
    ];
    const ui = userEvent.setup();
    renderProgram(<Audit />, { program: p });
    const rows = await screen.findAllByTestId('audit-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('cuelist.go');
    expect(screen.getByText('That is everything.')).toBeInTheDocument();

    await ui.click(rows[1] as HTMLElement);
    const detail = await screen.findByTestId('audit-detail');
    expect(detail).toHaveTextContent('user.create');
    expect(within(detail).getByTestId('audit-input')).toHaveTextContent('[redacted]');
    await ui.click(within(detail).getByRole('button', { name: 'Close details' }));
    expect(screen.queryByTestId('audit-detail')).toBeNull();
  });

  it('loads the next page from the cursor, by button and when scrolled to the end', async () => {
    const p = program();
    p.auditPages = [
      { entries: [entry(1), entry(2)], nextCursor: 'cursor-1' },
      { entries: [entry(3)], nextCursor: null },
    ];
    const ui = userEvent.setup();
    renderProgram(<Audit />, { program: p });
    expect(await screen.findAllByTestId('audit-row')).toHaveLength(2);
    expect(p.auditQueries[0]).toMatchObject({ limit: 100 });
    expect(p.auditQueries[0]).not.toHaveProperty('before');

    await ui.click(screen.getByRole('button', { name: 'Load older entries' }));
    await waitFor(() => expect(screen.getAllByTestId('audit-row')).toHaveLength(3));
    expect(p.auditQueries[1]).toMatchObject({ before: 'cursor-1' });
    expect(screen.queryByRole('button', { name: 'Load older entries' })).toBeNull();
    expect(observers.length).toBeGreaterThan(0);
  });

  it('refetches with the filters the form holds', async () => {
    const p = program();
    p.auditPages = [{ entries: [entry(1)], nextCursor: null }];
    const ui = userEvent.setup();
    renderProgram(<Audit />, { program: p });
    await screen.findAllByTestId('audit-row');
    await ui.selectOptions(screen.getByLabelText('Category'), 'playback');
    await ui.selectOptions(screen.getByLabelText('Via'), 'ui');
    await ui.selectOptions(screen.getByLabelText('Result'), 'false');
    await waitFor(() =>
      expect(p.auditQueries.at(-1)).toMatchObject({ category: 'playback', via: 'ui', ok: false }),
    );
    p.auditPages = [{ entries: [], nextCursor: null }];
    await ui.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Nothing matches these filters.')).toBeInTheDocument();
    await ui.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(p.auditQueries.at(-1)).not.toHaveProperty('category'));
  });
});
