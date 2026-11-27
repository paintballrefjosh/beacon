import { PERMISSIONS } from '@beacon/core';
import type {
  Actor,
  ApiToken,
  AuditEntry,
  CommandDescriptor,
  RolePermissions,
  ShowChangeEvent,
  User,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createContext } from '../src/services.js';
import { api, createToken, createUserAndLogin, disposeAll, makeServer, v1 } from './helpers.js';
import type { TestServer } from './helpers.js';

afterEach(disposeAll);

interface ErrorBody {
  error: { code: string; message: string };
}

const ADMIN_COMMANDS: Record<string, string> = {
  'user.create': 'users.manage',
  'user.update': 'users.manage',
  'user.delete': 'users.manage',
  'user.setPin': 'users.manage',
  'role.setPermissions': 'users.manage',
  'token.create': 'integrations.manage',
  'token.revoke': 'integrations.manage',
  'settings.update': 'system.settings',
};

async function setup() {
  const server = await makeServer();
  const admin = await createUserAndLogin(server, 'admin');
  const events: ShowChangeEvent[] = [];
  server.services.bus.subscribe((e) => {
    if (e.topic === 'show.changes') events.push(e.data as ShowChangeEvent);
  });
  const run = <T>(
    name: string,
    body: unknown = {},
    as: { cookie?: string; token?: string } = admin,
  ) => api<T>(server, 'POST', v1(`/commands/${name}`), { body, ...as });
  return { server, admin, events, run };
}

const auditRows = (server: TestServer): AuditEntry[] =>
  server.services.system.audit.query({ limit: 1000 });

describe('administration commands in the registry', () => {
  it('are listed with their permission and Show Lock flags', async () => {
    const { server } = await setup();
    const list = (await api<CommandDescriptor[]>(server, 'GET', v1('/commands'))).body;
    for (const [name, permission] of Object.entries(ADMIN_COMMANDS)) {
      const def = list.find((d) => d.name === name);
      expect(def, name).toMatchObject({
        permission,
        category: 'admin',
        undoable: false,
        showEdit: true,
        liveOutput: false,
        showLockExempt: false,
      });
    }
    expect(list.find((d) => d.name === 'user.create')?.secretInputs).toEqual(['pin', 'password']);
    expect(list.find((d) => d.name === 'user.setPin')?.secretInputs).toEqual(['pin']);
    expect(list.find((d) => d.name === 'token.create')?.secretOutputs).toEqual(['secret']);
  });

  it('are denied to roles without the permission, and the denial is audited', async () => {
    const { server, run } = await setup();
    const operator = await createUserAndLogin(server, 'operator');
    const programmer = await createUserAndLogin(server, 'programmer');
    const target = await createUserAndLogin(server, 'operator', 'target');
    const inputs: Record<string, unknown> = {
      'user.create': { name: 'x', role: 'operator', pin: '1234' },
      'user.update': { userId: target.userId, name: 'y' },
      'user.delete': { userId: target.userId },
      'user.setPin': { userId: target.userId, pin: '9999' },
      'role.setPermissions': { overrides: {} },
      'token.create': { name: 't', role: 'operator' },
      'token.revoke': { tokenId: '018f0000-0000-7000-8000-000000000000' },
      'settings.update': { 'playback.confirmReleaseAll': false },
    };
    for (const name of Object.keys(ADMIN_COMMANDS)) {
      for (const who of [operator, programmer]) {
        const res = await run<ErrorBody>(name, inputs[name], who);
        expect(res.status, `${name} as ${who.name}`).toBe(403);
        expect(res.body.error.code).toBe('FORBIDDEN');
      }
      const denied = auditRows(server).filter((e) => e.command === name && !e.ok);
      expect(denied.length, name).toBe(2);
      expect(denied[0]?.errorCode).toBe('FORBIDDEN');
    }
    // Nothing changed.
    expect(server.services.auth.listUsers().map((u) => u.name)).not.toContain('x');
    expect(server.services.system.settings.get('playback.confirmReleaseAll')).toBe(true);
  });

  it('user.* manage accounts through the registry and announce them', async () => {
    const { server, admin, run, events } = await setup();
    const created = await run<User>('user.create', {
      name: 'Sam',
      role: 'operator',
      pin: '2468',
      layoutLocked: true,
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ name: 'Sam', role: 'operator', layoutLocked: true });
    expect(JSON.stringify(created.body)).not.toContain('2468');

    // The same through REST (same URL and shape as before).
    const rest = await api<User>(server, 'POST', v1('/users'), {
      cookie: admin.cookie,
      body: { name: 'Pat', role: 'programmer', password: 'correct horse' },
    });
    expect(rest.status).toBe(201);
    expect(rest.body.layoutLocked).toBe(false);

    const updated = await run<User>('user.update', {
      userId: created.body.id,
      role: 'programmer',
      layoutLocked: false,
      disabled: false,
    });
    expect(updated.body).toMatchObject({ role: 'programmer', layoutLocked: false });
    const restUpdated = await api<User>(server, 'PATCH', v1(`/users/${created.body.id}`), {
      cookie: admin.cookie,
      body: { layoutLocked: true },
    });
    expect(restUpdated.body.layoutLocked).toBe(true);

    // The new PIN works at the login endpoint; the old one does not.
    const pin = await run<User>('user.setPin', { userId: created.body.id, pin: '8642' });
    expect(pin.status).toBe(200);
    const login = (pin: string) =>
      api(server, 'POST', v1('/auth/login'), { body: { name: 'Sam', pin } });
    expect((await login('2468')).status).toBe(401);
    expect((await login('8642')).status).toBe(200);

    // Cannot delete yourself; can delete others.
    const self = await run<ErrorBody>('user.delete', { userId: admin.userId });
    expect(self.status).toBe(409);
    expect((await run('user.delete', { userId: created.body.id })).body).toEqual({
      userId: created.body.id,
      deleted: true,
    });
    expect(
      (await api(server, 'DELETE', v1(`/users/${rest.body.id}`), { cookie: admin.cookie })).status,
    ).toBe(204);

    // Validation errors come from the command schema.
    const both = await run<ErrorBody>('user.create', {
      name: 'z',
      role: 'operator',
      pin: '1234',
      password: 'longenough',
    });
    expect(both.status).toBe(400);

    const userEvents = events.filter((e) => e.entity === 'user').map((e) => e.op);
    expect(userEvents).toEqual([
      'create',
      'create',
      'update',
      'update',
      'update',
      'delete',
      'delete',
    ]);
  });

  it('exposes layoutLocked in the session (/auth/me) and the user list', async () => {
    const { server, admin, run } = await setup();
    const op = await createUserAndLogin(server, 'operator', 'volunteer');
    const me = () =>
      api<{ user: User }>(server, 'GET', v1('/auth/me'), { cookie: op.cookie }).then(
        (r) => r.body.user,
      );
    expect((await me()).layoutLocked).toBe(false);
    await run('user.update', { userId: op.userId, layoutLocked: true });
    expect((await me()).layoutLocked).toBe(true);
    const list = await api<User[]>(server, 'GET', v1('/users'), { cookie: admin.cookie });
    expect(list.body.find((u) => u.id === op.userId)?.layoutLocked).toBe(true);
  });

  it('role.setPermissions and settings.update work through the registry', async () => {
    const { server, admin, run, events } = await setup();
    const roles = await run<RolePermissions>('role.setPermissions', {
      overrides: { operator: { 'programmer.blind': true } },
    });
    expect(roles.status).toBe(200);
    expect(roles.body.effective.operator).toContain('programmer.blind');
    // REST keeps its shape: the body is the overrides themselves.
    const rest = await api<RolePermissions>(server, 'PUT', v1('/roles/permissions'), {
      cookie: admin.cookie,
      body: { operator: { 'programmer.blind': false } },
    });
    expect(rest.body.effective.operator).not.toContain('programmer.blind');

    const settings = await run<Record<string, unknown>>('settings.update', {
      'playback.confirmReleaseAll': false,
      'playback.confirmRestoreHouse': true,
      'playback.restoreHouseReleaseSec': 2.5,
    });
    expect(settings.body).toMatchObject({
      'playback.confirmReleaseAll': false,
      'playback.confirmRestoreHouse': true,
      'playback.restoreHouseReleaseSec': 2.5,
    });
    const bad = await run<ErrorBody>('settings.update', { showLock: true });
    expect(bad.status).toBe(400);
    expect(
      events
        .filter((e) => e.entity === 'settings')
        .map((e) => e.ids[0])
        .sort(),
    ).toEqual(
      [
        'rolePermissions',
        'rolePermissions',
        'playback.confirmReleaseAll',
        'playback.confirmRestoreHouse',
        'playback.restoreHouseReleaseSec',
      ].sort(),
    );
  });

  it('token.create / token.revoke return the secret once and revoke immediately', async () => {
    const { server, admin, run } = await setup();
    const created = await run<{ token: ApiToken; secret: string }>('token.create', {
      name: 'Companion',
      role: 'operator',
    });
    expect(created.status).toBe(200);
    expect(created.body.secret).toMatch(/^bcn_/);
    const ping = () =>
      api(server, 'POST', v1('/commands/system.ping'), {
        token: created.body.secret,
        body: {},
      });
    expect((await ping()).status).toBe(200);
    const revoked = await run<ApiToken>('token.revoke', { tokenId: created.body.token.id });
    expect(revoked.body.revokedAt).toBeDefined();
    expect((await ping()).status).toBe(401);
    // Tokens cannot mint tokens (only a signed-in user can).
    const second = await createToken(server, admin.cookie, { role: 'admin' });
    const viaToken = await run<ErrorBody>(
      'token.create',
      { name: 'child', role: 'operator' },
      { token: second.secret },
    );
    expect(viaToken.status).toBe(403);
  });
});

/**
 * Short numeric PINs can turn up by chance inside ids, timestamps and durations, so blank those out
 * before looking for a leaked secret.
 */
const withoutIds = (text: string): string =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>')
    .replace(/"(duration_ms|durationMs|at|seq|rev|version)":\d+/g, '"$1":0');

describe('secrets never reach the audit log or change events', () => {
  it('redacts PINs, passwords and token secrets', async () => {
    const { server, admin, run, events } = await setup();
    const seen: unknown[] = [];
    server.services.bus.subscribe((e) => seen.push(e));

    const created = await run<User>('user.create', { name: 'Sam', role: 'operator', pin: '7421' });
    await run('user.create', { name: 'Pat', role: 'operator', password: 'pw-secret-9' });
    await api(server, 'POST', v1('/users'), {
      cookie: admin.cookie,
      body: { name: 'Lee', role: 'operator', pin: '5309' },
    });
    await run('user.setPin', { userId: created.body.id, pin: '1999' });
    await run('user.update', { userId: created.body.id, password: 'new-pw-secret' });
    const token = await run<{ token: ApiToken; secret: string }>('token.create', {
      name: 'AI',
      role: 'operator',
    });
    // A failed call must not leak either (validation: both credentials).
    await run('user.create', {
      name: 'Bad',
      role: 'operator',
      pin: '3141',
      password: 'pw-secret-9',
    });

    const dump = withoutIds(
      JSON.stringify(server.services.system.db.prepare('SELECT * FROM audit_log').all()),
    );
    for (const secret of [
      '7421',
      'pw-secret-9',
      '5309',
      '1999',
      'new-pw-secret',
      '3141',
      token.body.secret,
    ]) {
      expect(dump, secret).not.toContain(secret);
    }
    const create = server.services.system.audit.query({ command: 'user.create' });
    expect(create.map((e) => e.input)).toEqual(
      expect.arrayContaining([
        { name: 'Sam', role: 'operator', pin: '[redacted]' },
        { name: 'Pat', role: 'operator', password: '[redacted]' },
      ]),
    );
    expect(server.services.system.audit.query({ command: 'user.setPin' })[0]?.input).toEqual({
      userId: created.body.id,
      pin: '[redacted]',
    });
    // The failed call (both credentials) is audited as failed, with both redacted.
    expect(create[0]).toMatchObject({
      ok: false,
      errorCode: 'VALIDATION',
      input: { pin: '[redacted]', password: '[redacted]' },
    });

    const wire = withoutIds(JSON.stringify([events, seen]));
    for (const secret of [
      '7421',
      'pw-secret-9',
      '5309',
      '1999',
      'new-pw-secret',
      token.body.secret,
    ]) {
      expect(wire, secret).not.toContain(secret);
    }
    // The token event carries only the metadata.
    const tokenEvent = events.find((e) => e.entity === 'token');
    expect(tokenEvent?.patch[0]).toMatchObject({ op: 'add', path: '' });
    expect(JSON.stringify(tokenEvent)).not.toContain('secret');
  });
});

describe('Show Lock and administration', () => {
  it('blocks admin commands for tokens (api) and MCP while locked, not for the UI', async () => {
    const { server, admin, run } = await setup();
    const token = await createToken(server, admin.cookie, { role: 'admin' });
    await run('show.lock');

    for (const [name, input] of [
      ['user.create', { name: 'n', role: 'operator', pin: '1234' }],
      ['token.create', { name: 'n', role: 'operator' }],
      ['settings.update', { 'playback.confirmReleaseAll': false }],
      ['role.setPermissions', { overrides: {} }],
    ] as const) {
      const res = await run<ErrorBody>(name, input, { token: token.secret });
      expect(res.status, name).toBe(423);
      expect(res.body.error.code).toBe('SHOW_LOCKED');
    }
    // The UI (the signed-in admin) can still administrate.
    expect((await run('user.create', { name: 'n', role: 'operator', pin: '1234' })).status).toBe(
      200,
    );

    const mcp: Actor = {
      kind: 'token',
      id: token.id,
      displayName: 'AI',
      role: 'admin',
      permissions: PERMISSIONS,
      via: 'mcp',
    };
    const outcome = await server.registry.run(
      'settings.update',
      {},
      createContext(server.services, mcp),
    );
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.error.code).toBe('SHOW_LOCKED');
  });

  it('works through the API again once unlocked', async () => {
    const { server, admin, run } = await setup();
    const token = await createToken(server, admin.cookie, { role: 'admin' });
    await run('show.lock');
    await run('show.unlock');
    expect(
      (
        await run(
          'user.create',
          { name: 'n', role: 'operator', pin: '1234' },
          { token: token.secret },
        )
      ).status,
    ).toBe(200);
  });
});

describe('audit of unknown commands and the audit API', () => {
  it('records calls to commands that do not exist', async () => {
    const { server, run } = await setup();
    const res = await run<ErrorBody>('does.notExist', { pin: '4444', x: 1 });
    expect(res.status).toBe(404);
    const row = server.services.system.audit.query({ command: 'does.notExist' })[0];
    expect(row).toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
      actor: { kind: 'user', via: 'ui' },
      input: { pin: '[redacted]', x: 1 },
    });
  });

  it('pages and filters by command, category, via, ok, actor and time', async () => {
    const { server, admin, run } = await setup();
    const token = await createToken(server, admin.cookie, { role: 'operator' });
    const get = (query: Record<string, string>) =>
      api<AuditEntry[]>(server, 'GET', v1('/audit'), { cookie: admin.cookie, query });

    // A GO (rejected here: no show is open, but it is recorded), pings, an unknown command.
    await run('cuelist.go', { cuelistId: '018f0000-0000-7000-8000-000000000000' });
    await run(
      'cuelist.go',
      { cuelistId: '018f0000-0000-7000-8000-000000000000' },
      { token: token.secret },
    );
    await run('master.grand.set', { level: 0.5 }, { token: token.secret });
    for (let i = 0; i < 4; i++) await run('system.ping', {}, { token: token.secret });
    await run('nope.nothing', {});

    const playback = await get({ category: 'playback' });
    expect(playback.body.map((e) => e.command).sort()).toEqual([
      'cuelist.go',
      'cuelist.go',
      'master.grand.set',
    ]);
    expect(playback.body.find((e) => e.command === 'master.grand.set')).toMatchObject({
      ok: true,
      actor: { kind: 'token', via: 'api' },
    });
    expect((await get({ command: 'cuelist.go' })).body).toHaveLength(2);
    expect((await get({ via: 'api', category: 'playback' })).body).toHaveLength(2);
    expect((await get({ category: 'system', via: 'api' })).body).toHaveLength(4);
    const failed = await get({ ok: 'false' });
    expect(failed.body.every((e) => !e.ok)).toBe(true);
    expect(failed.body.map((e) => e.command)).toEqual(
      expect.arrayContaining(['cuelist.go', 'nope.nothing']),
    );
    expect((await get({ actor: 'admin-user', via: 'ui' })).body.length).toBeGreaterThan(0);
    expect((await get({ actor: token.id })).body.length).toBe(6);
    expect((await get({ category: 'auth' })).body.every((e) => e.command.startsWith('auth.'))).toBe(
      true,
    );

    // Paging: newest first, `X-Next-Cursor` -> `before`.
    const all = (await get({ limit: '1000' })).body;
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await get({ limit: '3', ...(cursor ? { before: cursor } : {}) });
      expect(res.body.length).toBeLessThanOrEqual(3);
      seen.push(...res.body.map((e) => e.id));
      const next = res.headers['x-next-cursor'];
      if (typeof next !== 'string') break;
      cursor = next;
    }
    expect(seen).toEqual(all.map((e) => e.id));
    expect(new Set(seen).size).toBe(seen.length);

    // Time bounds.
    const first = all[all.length - 1] as AuditEntry;
    expect((await get({ until: first.at })).body).toEqual([]);
    expect((await get({ since: new Date(Date.now() + 60_000).toISOString() })).body).toEqual([]);

    // Only users.manage (Admins) may read it.
    const programmer = await createUserAndLogin(server, 'programmer');
    expect((await api(server, 'GET', v1('/audit'), { cookie: programmer.cookie })).status).toBe(
      403,
    );
  });

  it('records a playback GO with its actor, channel and show', async () => {
    const { server, run } = await setup();
    const venue = (await run<{ id: string }>('venue.create', { name: 'V' })).body;
    const show = (await run<{ id: string }>('show.create', { name: 'S', venueId: venue.id })).body;
    await run('show.open', { showId: show.id });
    const lists = await api<{ id: string }[]>(server, 'GET', v1('/cuelists'), {
      cookie: (await createUserAndLogin(server, 'admin', 'second-admin')).cookie,
    });
    const go = await run('cuelist.go', { cuelistId: lists.body[0]?.id });
    expect(go.status).toBe(200);
    expect(server.services.system.audit.query({ command: 'cuelist.go' })[0]).toMatchObject({
      ok: true,
      showId: show.id,
      undoable: false,
      actor: { kind: 'user', via: 'ui' },
      input: { cuelistId: lists.body[0]?.id },
    });
  });
});
