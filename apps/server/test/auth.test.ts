import { afterEach, describe, expect, it } from 'vitest';
import type { ApiToken, User } from '@beacon/core';
import {
  api,
  createToken,
  createUserAndLogin,
  disposeAll,
  makeServer,
  makeTempDir,
  v1,
} from './helpers.js';
import type { TestServer } from './helpers.js';

afterEach(disposeAll);

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe('first-run setup', () => {
  it('reports that setup is needed, then creates the first admin from loopback', async () => {
    const server = await makeServer();
    expect((await api<{ needsSetup: boolean }>(server, 'GET', v1('/setup'))).body.needsSetup).toBe(
      true,
    );

    const res = await api<{ user: User }>(server, 'POST', v1('/setup'), {
      body: { name: 'Alice', pin: '1234' },
    });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ name: 'Alice', role: 'admin' });
    expect(JSON.stringify(res.body)).not.toMatch(/hash|1234/);
    expect(res.cookies.map((c) => c.name)).toContain('beacon_session');

    expect((await api<{ needsSetup: boolean }>(server, 'GET', v1('/setup'))).body.needsSetup).toBe(
      false,
    );
  });

  it('returns 409 once an admin exists', async () => {
    const server = await makeServer();
    await api(server, 'POST', v1('/setup'), { body: { name: 'Alice', pin: '1234' } });
    const again = await api<ErrorBody>(server, 'POST', v1('/setup'), {
      body: { name: 'Mallory', pin: '9999' },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CONFLICT');
  });

  it('refuses setup from a non-loopback address', async () => {
    const server = await makeServer();
    for (const remoteAddress of ['192.168.1.50', '10.0.0.7', '::ffff:192.168.1.50']) {
      const res = await api<ErrorBody>(server, 'POST', v1('/setup'), {
        body: { name: 'Mallory', pin: '9999' },
        remoteAddress,
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    // An X-Forwarded-For header cannot fake loopback.
    const spoofed = await api(server, 'POST', v1('/setup'), {
      body: { name: 'Mallory', pin: '9999' },
      remoteAddress: '192.168.1.50',
      headers: { 'x-forwarded-for': '127.0.0.1' },
    });
    expect(spoofed.status).toBe(403);
    expect(server.services.auth.needsSetup()).toBe(true);
  });

  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('accepts loopback address %s', async (ip) => {
    const server = await makeServer();
    const res = await api(server, 'POST', v1('/setup'), {
      body: { name: 'Alice', password: 'correct horse' },
      remoteAddress: ip,
    });
    expect(res.status).toBe(201);
  });

  it('validates the credential', async () => {
    const server = await makeServer();
    const short = await api<ErrorBody>(server, 'POST', v1('/setup'), {
      body: { name: 'Alice', pin: '123' },
    });
    expect(short.status).toBe(400);
    const both = await api<ErrorBody>(server, 'POST', v1('/setup'), {
      body: { name: 'Alice', pin: '1234', password: 'longenough' },
    });
    expect(both.status).toBe(400);
    const none = await api<ErrorBody>(server, 'POST', v1('/setup'), { body: { name: 'Alice' } });
    expect(none.status).toBe(400);
    expect(server.services.auth.needsSetup()).toBe(true);
  });
});

describe('login, logout and me', () => {
  it('logs in with a PIN, sets a hardened cookie, and identifies the user', async () => {
    const server = await makeServer();
    await server.services.auth.createUser({
      name: 'Bob',
      role: 'programmer',
      credential: { kind: 'pin', secret: '2468' },
    });

    const login = await api<{ user: User }>(server, 'POST', v1('/auth/login'), {
      body: { name: 'bob', pin: '2468' }, // names are case-insensitive
    });
    expect(login.status).toBe(200);
    expect(login.body.user.name).toBe('Bob');
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie).toContain('beacon_session=');
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Strict/i);
    expect(setCookie).toMatch(/Path=\//);

    const cookie = `beacon_session=${login.cookies[0]?.value}`;
    const me = await api<{ actor: { kind: string; via: string; role: string }; user: User }>(
      server,
      'GET',
      v1('/auth/me'),
      { cookie },
    );
    expect(me.status).toBe(200);
    expect(me.body.actor).toMatchObject({ kind: 'user', via: 'ui', role: 'programmer' });
    expect(me.body.user.name).toBe('Bob');
  });

  it('logs in with a password and rejects a wrong secret with a generic message', async () => {
    const server = await makeServer();
    await server.services.auth.createUser({
      name: 'Carol',
      role: 'operator',
      credential: { kind: 'password', secret: 'a long password' },
    });
    const ok = await api(server, 'POST', v1('/auth/login'), {
      body: { name: 'Carol', password: 'a long password' },
    });
    expect(ok.status).toBe(200);

    const wrong = await api<ErrorBody>(server, 'POST', v1('/auth/login'), {
      body: { name: 'Carol', password: 'nope nope nope' },
    });
    const unknown = await api<ErrorBody>(server, 'POST', v1('/auth/login'), {
      body: { name: 'Nobody', password: 'nope nope nope' },
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('requires authentication for /auth/me and ends the session on logout', async () => {
    const server = await makeServer();
    expect((await api(server, 'GET', v1('/auth/me'))).status).toBe(401);

    const { cookie } = await createUserAndLogin(server, 'operator');
    expect((await api(server, 'GET', v1('/auth/me'), { cookie })).status).toBe(200);

    const out = await api(server, 'POST', v1('/auth/logout'), { cookie });
    expect(out.status).toBe(204);
    expect(String(out.headers['set-cookie'])).toMatch(/beacon_session=;/);
    expect((await api(server, 'GET', v1('/auth/me'), { cookie })).status).toBe(401);
  });

  it('rejects expired sessions', async () => {
    let now = Date.now();
    const server = await makeServer({ now: () => now, auth: { sessionTtlMs: 60_000 } });
    const { cookie } = await createUserAndLogin(server, 'operator');
    expect((await api(server, 'GET', v1('/auth/me'), { cookie })).status).toBe(200);
    now += 61_000;
    expect((await api(server, 'GET', v1('/auth/me'), { cookie })).status).toBe(401);
  });

  it('stops honouring sessions of disabled users', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const other = await createUserAndLogin(server, 'operator');
    const res = await api(server, 'PATCH', v1(`/users/${other.userId}`), {
      cookie: admin.cookie,
      body: { disabled: true },
    });
    expect(res.status).toBe(200);
    expect((await api(server, 'GET', v1('/auth/me'), { cookie: other.cookie })).status).toBe(401);
    const relogin = await api(server, 'POST', v1('/auth/login'), {
      body: { name: other.name, pin: other.pin },
    });
    expect(relogin.status).toBe(401);
  });

  it('rejects cross-origin state changes made with a session cookie', async () => {
    const server = await makeServer();
    const { cookie } = await createUserAndLogin(server, 'admin');
    const res = await api<ErrorBody>(server, 'POST', v1('/commands/system.ping'), {
      cookie,
      body: {},
      headers: { origin: 'https://evil.example', host: 'localhost:8080' },
    });
    expect(res.status).toBe(403);
    const same = await api(server, 'POST', v1('/commands/system.ping'), {
      cookie,
      body: {},
      headers: { origin: 'http://localhost:8080', host: 'localhost:8080' },
    });
    expect(same.status).toBe(200);
  });
});

describe('changing your own PIN or password', () => {
  const change = (server: TestServer, cookie: string, body: object) =>
    api<ErrorBody>(server, 'PUT', v1('/auth/credential'), { cookie, body });
  const login = (server: TestServer, body: object) =>
    api(server, 'POST', v1('/auth/login'), { body });

  it('needs the current one, keeps this session and ends the others', async () => {
    const server = await makeServer();
    await server.services.auth.createUser({
      name: 'Bob',
      role: 'operator',
      credential: { kind: 'pin', secret: '1111' },
    });
    const signIn = async () => {
      const res = await login(server, { name: 'Bob', pin: '1111' });
      return `beacon_session=${res.cookies.find((c) => c.name === 'beacon_session')?.value ?? ''}`;
    };
    const here = await signIn();
    const elsewhere = await signIn();

    const wrong = await change(server, here, { current: '2222', pin: '4321' });
    expect(wrong.status).toBe(400);
    expect((await change(server, here, { current: '1111', pin: '12' })).status).toBe(400);
    expect((await change(server, here, { current: '1111', pin: '4321' })).status).toBe(200);

    expect((await api(server, 'GET', v1('/auth/me'), { cookie: here })).status).toBe(200);
    expect((await api(server, 'GET', v1('/auth/me'), { cookie: elsewhere })).status).toBe(401);
    expect((await login(server, { name: 'Bob', pin: '1111' })).status).toBe(401);
    expect((await login(server, { name: 'Bob', pin: '4321' })).status).toBe(200);
    const audit = server.services.system.audit.query({ command: 'auth.credential' });
    expect(audit.filter((row) => row.ok)).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toMatch(/4321|1111/);
  });

  it('locks out after repeated wrong answers, and is not for tokens', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    for (let i = 0; i < 5; i++) {
      expect((await change(server, admin.cookie, { current: 'no', pin: '4321' })).status).toBe(400);
    }
    expect((await change(server, admin.cookie, { current: 'no', pin: '4321' })).status).toBe(429);
    const { secret } = await createToken(server, admin.cookie, { name: 'Bot', role: 'admin' });
    const res = await api(server, 'PUT', v1('/auth/credential'), {
      token: secret,
      body: { current: 'x', pin: '4321' },
    });
    expect(res.status).toBe(403);
  });
});

describe('the shortest PIN for Admins', () => {
  const change = (server: TestServer, cookie: string, body: object) =>
    api(server, 'PUT', v1('/auth/credential'), { cookie, body });

  it('holds for new PINs of Admins only, and reminds who has a shorter one', async () => {
    const server = await makeServer();
    const { auth, system } = server.services;
    const pin = (secret: string) => ({ kind: 'pin' as const, secret });
    const root = await auth.createUser({ name: 'Root', role: 'admin', credential: pin('1234') });
    system.settings.set('security.adminPinLength', 6);

    // The old PIN still works, with a reminder.
    const old = await api<{ adminPinLength?: number }>(server, 'POST', v1('/auth/login'), {
      body: { name: 'Root', pin: '1234' },
    });
    expect([old.status, old.body.adminPinLength]).toEqual([200, 6]);
    const cookie = `beacon_session=${old.cookies[0]?.value}`;

    const short = await api<ErrorBody>(server, 'POST', v1('/users'), {
      cookie,
      body: { name: 'Two', role: 'admin', pin: '12345' },
    });
    expect(short.status).toBe(400);
    expect(short.body.error.message).toMatch(/at least 6 digits/);
    const own = { current: '1234', pin: '54321' };
    expect((await change(server, cookie, own)).status).toBe(400);
    await expect(auth.updateUser(root.id, { credential: pin('54321') })).rejects.toThrow(/6/);

    // Others, and passwords, are as before.
    const operator = { name: 'Olga', role: 'operator' as const, credential: pin('1111') };
    const olga = await auth.createUser(operator);
    await expect(
      auth.updateUser(olga.id, { role: 'admin', credential: pin('2222') }),
    ).rejects.toThrow(/6/);
    await auth.createUser({
      name: 'Pw',
      role: 'admin',
      credential: { kind: 'password', secret: 'long enough' },
    });

    expect((await change(server, cookie, { current: '1234', pin: '654321' })).status).toBe(200);
    for (const body of [
      { name: 'Root', pin: '654321' },
      { name: 'Olga', pin: '1111' },
      { name: 'Pw', password: 'long enough' },
    ]) {
      const res = await api(server, 'POST', v1('/auth/login'), { body });
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('adminPinLength');
    }
  });
});

describe('login lockout', () => {
  it('a burst of simultaneous guesses gets no more tries than one after another', async () => {
    const server = await makeServer();
    await server.services.auth.createUser({
      name: 'Bob',
      role: 'admin',
      credential: { kind: 'pin', secret: '9999' },
    });
    const statuses = await Promise.all(
      Array.from({ length: 60 }, async (_, i) => {
        const body = { name: 'Bob', pin: String(1000 + i) };
        return (await api(server, 'POST', v1('/auth/login'), { body })).status;
      }),
    );
    expect(statuses.filter((status) => status === 401)).toHaveLength(5);
    expect(statuses.filter((status) => status === 429)).toHaveLength(55);
  });

  it('locks out a user + address after repeated failures, with backoff', async () => {
    let now = 1_700_000_000_000;
    const server = await makeServer({
      now: () => now,
      auth: { userThrottle: { threshold: 3, baseDelayMs: 10_000, maxDelayMs: 40_000 } },
    });
    await server.services.auth.createUser({
      name: 'Dave',
      role: 'operator',
      credential: { kind: 'pin', secret: '1111' },
    });
    const attempt = (pin: string, remoteAddress = '192.168.1.20') =>
      api<ErrorBody>(server, 'POST', v1('/auth/login'), {
        body: { name: 'Dave', pin },
        remoteAddress,
      });

    for (let i = 0; i < 3; i++) expect((await attempt('0000')).status).toBe(401);

    // Locked: even the right PIN is refused, and the client is told when to retry.
    const locked = await attempt('1111');
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);

    // A different address is not affected (the lockout is per user + IP).
    expect((await attempt('1111', '192.168.1.99')).status).toBe(200);

    // After the delay the right PIN works again.
    now += 10_001;
    expect((await attempt('1111')).status).toBe(200);

    // Backoff doubles with each further failure.
    for (let i = 0; i < 3; i++) await attempt('0000');
    now += 10_001;
    expect((await attempt('0000')).status).toBe(401); // 4th failure -> 20 s lockout
    now += 10_001;
    expect((await attempt('1111')).status).toBe(429);
    now += 10_001;
    expect((await attempt('1111')).status).toBe(200);
  });
});

describe('API tokens', () => {
  it('keeps programmer.live apart from program.edit, and ignores retired permission keys', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const permissionsOf = async (token: string) =>
      (await api<{ actor: { permissions: string[] } }>(server, 'GET', v1('/auth/me'), { token }))
        .body.actor.permissions;

    // Operators may edit now: people get Live with it, an Operator token does not.
    const set = await api(server, 'PUT', v1('/roles/permissions'), {
      cookie: admin.cookie,
      body: { operator: { 'program.edit': true } },
    });
    expect(set.status).toBe(200);
    const byRole = await createToken(server, admin.cookie, { role: 'operator' });
    expect(await permissionsOf(byRole.secret)).toContain('program.edit');
    expect(await permissionsOf(byRole.secret)).not.toContain('programmer.live');

    // A token made before Blind was removed still works, without the old key.
    const old = await createToken(server, admin.cookie, { permissions: ['program.edit'] });
    server.services.system.db
      .prepare('UPDATE api_tokens SET permissions = ? WHERE id = ?')
      .run(JSON.stringify(['program.edit', 'programmer.blind']), old.id);
    expect(await permissionsOf(old.secret)).toEqual(['program.edit']);
  });

  it('a token has no more than its creator has now', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const helper = await createUserAndLogin(server, 'admin', 'helper');
    const byRole = await createToken(server, helper.cookie, { role: 'admin' });
    const custom = await createToken(server, helper.cookie, {
      permissions: ['users.manage', 'playback.run'],
    });
    const me = (token: string) =>
      api<{ actor: { role: string | null; permissions: string[] } }>(
        server,
        'GET',
        v1('/auth/me'),
        { token },
      );
    const change = (body: object) =>
      api(server, 'POST', v1('/commands/user.update'), {
        cookie: admin.cookie,
        body: { userId: helper.userId, ...body },
      });
    expect((await me(byRole.secret)).body.actor.role).toBe('admin');

    expect((await change({ role: 'operator' })).status).toBe(200);
    const demoted = (await me(byRole.secret)).body.actor;
    expect(demoted.role).toBe('operator');
    expect(demoted.permissions).toContain('playback.run');
    expect(demoted.permissions).not.toContain('users.manage');
    expect((await me(custom.secret)).body.actor.permissions).toEqual(['playback.run']);

    await change({ disabled: true });
    expect((await me(byRole.secret)).status).toBe(401);
    await change({ disabled: false, role: 'admin' });
    expect((await me(byRole.secret)).body.actor.role).toBe('admin');
  });

  it('deleting a user revokes the tokens they made, also those of earlier deletions', async () => {
    const dataDir = makeTempDir();
    const server = await makeServer({ dataDir });
    const admin = await createUserAndLogin(server, 'admin');
    const helper = await createUserAndLogin(server, 'admin', 'helper');
    const own = await createToken(server, admin.cookie, { role: 'admin' });
    const theirs = await createToken(server, helper.cookie, { role: 'admin' });
    const status = async (from: typeof server, token: string) =>
      (await api(from, 'GET', v1('/users'), { token })).status;
    expect(await status(server, theirs.secret)).toBe(200);

    server.services.auth.deleteUser(helper.userId);
    expect(await status(server, theirs.secret)).toBe(401);
    expect(await status(server, own.secret)).toBe(200);
    const revoked = (s: typeof server) =>
      s.services.auth.listTokens().find((token) => token.id === theirs.id)?.revokedAt;
    expect(revoked(server)).toBeTruthy();

    // An older version left the token in place.
    server.services.system.db.prepare('UPDATE api_tokens SET revoked_at = NULL').run();
    await server.dispose();
    const next = await makeServer({ dataDir });
    expect(revoked(next)).toBeTruthy();
    expect(await status(next, own.secret)).toBe(200);
  });

  it('creates a token whose secret is shown once and works as a bearer credential', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const created = await api<{ token: ApiToken; secret: string }>(server, 'POST', v1('/tokens'), {
      cookie: admin.cookie,
      body: { name: 'Companion', role: 'operator' },
    });
    expect(created.status).toBe(201);
    expect(created.body.secret).toMatch(/^bcn_[A-Za-z0-9_-]{40,}$/);
    expect(created.body.token).toMatchObject({ name: 'Companion', role: 'operator' });

    // Only the hash is stored.
    const row = server.services.system.db.prepare('SELECT secret_hash FROM api_tokens').get() as {
      secret_hash: string;
    };
    expect(row.secret_hash).not.toContain(created.body.secret);
    expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);

    // The secret is not retrievable later.
    const list = await api<ApiToken[]>(server, 'GET', v1('/tokens'), { cookie: admin.cookie });
    expect(JSON.stringify(list.body)).not.toContain(created.body.secret);
    expect(JSON.stringify(list.body)).not.toMatch(/secret/i);

    const me = await api<{
      actor: { kind: string; via: string; role: string; permissions: string[] };
    }>(server, 'GET', v1('/auth/me'), { token: created.body.secret });
    expect(me.status).toBe(200);
    expect(me.body.actor).toMatchObject({ kind: 'token', via: 'api', role: 'operator' });
    expect(me.body.actor.permissions).toContain('playback.run');
    expect(me.body.actor.permissions).not.toContain('show.manage');
  });

  it('rejects unknown, revoked and expired tokens with a clear message', async () => {
    let now = Date.now();
    const server = await makeServer({ now: () => now });
    const admin = await createUserAndLogin(server, 'admin');

    expect((await api(server, 'GET', v1('/auth/me'), { token: 'bcn_nope' })).status).toBe(401);

    const revocable = await createToken(server, admin.cookie, { role: 'operator' });
    expect((await api(server, 'GET', v1('/auth/me'), { token: revocable.secret })).status).toBe(
      200,
    );
    const revoked = await api<ApiToken>(server, 'DELETE', v1(`/tokens/${revocable.id}`), {
      cookie: admin.cookie,
    });
    expect(revoked.status).toBe(200);
    expect(revoked.body.revokedAt).toBeDefined();
    const after = await api<ErrorBody>(server, 'GET', v1('/auth/me'), { token: revocable.secret });
    expect(after.status).toBe(401);
    expect(after.body.error.message).toMatch(/revoked/i);

    const expiring = await createToken(server, admin.cookie, {
      role: 'operator',
      expiresAt: new Date(now + 60_000).toISOString(),
    });
    expect((await api(server, 'GET', v1('/auth/me'), { token: expiring.secret })).status).toBe(200);
    now += 61_000;
    const expired = await api<ErrorBody>(server, 'GET', v1('/auth/me'), { token: expiring.secret });
    expect(expired.status).toBe(401);
    expect(expired.body.error.message).toMatch(/expired/i);
  });

  it('rejects an already-expired expiry date when creating', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const res = await api(server, 'POST', v1('/tokens'), {
      cookie: admin.cookie,
      body: { name: 'old', role: 'operator', expiresAt: '2020-01-01T00:00:00.000Z' },
    });
    expect(res.status).toBe(400);
  });

  it('enforces a custom permission list instead of the role', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const { secret, id } = await createToken(server, admin.cookie, {
      permissions: ['show.view', 'show.lock'],
    });
    // Public metadata matches the actor: no role, just the custom list.
    const listed = await api<ApiToken[]>(server, 'GET', v1('/tokens'), { cookie: admin.cookie });
    expect(listed.body.find((t) => t.id === id)).toMatchObject({
      role: null,
      permissions: ['show.view', 'show.lock'],
    });
    const me = await api<{ actor: { role: string | null; permissions: string[] } }>(
      server,
      'GET',
      v1('/auth/me'),
      { token: secret },
    );
    expect(me.body.actor.role).toBeNull();
    expect(me.body.actor.permissions).toEqual(['show.view', 'show.lock']);

    expect((await api(server, 'GET', v1('/shows'), { token: secret })).status).toBe(200);
    const denied = await api<ErrorBody>(server, 'POST', v1('/commands/master.grand.set'), {
      token: secret,
      body: { level: 0.5 },
    });
    expect(denied.status).toBe(403);
    expect(
      (await api(server, 'POST', v1('/commands/show.lock'), { token: secret, body: {} })).status,
    ).toBe(200);
  });

  it('requires exactly one of a role or a custom permissions list', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const create = (body: object) =>
      api(server, 'POST', v1('/tokens'), { cookie: admin.cookie, body: { name: 't', ...body } });
    expect((await create({})).status).toBe(400);
    expect((await create({ role: 'operator', permissions: ['show.view'] })).status).toBe(400);
    expect((await create({ permissions: [] })).status).toBe(400);
    expect((await create({ role: 'operator' })).status).toBe(201);
    expect((await create({ permissions: ['show.view'] })).status).toBe(201);
  });

  it('only lets managers of integrations create tokens, and only for permissions they hold', async () => {
    const server = await makeServer();
    const operator = await createUserAndLogin(server, 'operator');
    const programmer = await createUserAndLogin(server, 'programmer');
    expect((await api(server, 'GET', v1('/tokens'), { cookie: operator.cookie })).status).toBe(403);

    // Give programmers integrations.manage but not users.manage, then try to mint an admin token.
    const admin = await createUserAndLogin(server, 'admin');
    await api(server, 'PUT', v1('/roles/permissions'), {
      cookie: admin.cookie,
      body: { programmer: { 'integrations.manage': true } },
    });
    const escalate = await api<ErrorBody>(server, 'POST', v1('/tokens'), {
      cookie: programmer.cookie,
      body: { name: 'sneaky', role: 'admin' },
    });
    expect(escalate.status).toBe(403);
    expect(escalate.body.error.message).toMatch(/cannot grant/i);
    const fine = await api(server, 'POST', v1('/tokens'), {
      cookie: programmer.cookie,
      body: { name: 'fine', role: 'operator' },
    });
    expect(fine.status).toBe(201);
  });

  it('does not let a token create tokens or users', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const adminToken = await createToken(server, admin.cookie, { role: 'admin' });
    const res = await api<ErrorBody>(server, 'POST', v1('/tokens'), {
      token: adminToken.secret,
      body: { name: 'child', role: 'operator' },
    });
    expect(res.status).toBe(403);
  });

  it('updates last_used, throttled', async () => {
    let now = Date.now();
    const server = await makeServer({ now: () => now, auth: { touchIntervalMs: 60_000 } });
    const admin = await createUserAndLogin(server, 'admin');
    const { secret, id } = await createToken(server, admin.cookie, { role: 'operator' });
    const lastUsed = () =>
      (server.services.system.tokens.get(id) as { lastUsedAt?: string }).lastUsedAt;

    expect(lastUsed()).toBeUndefined();
    await api(server, 'GET', v1('/auth/me'), { token: secret });
    const first = lastUsed();
    expect(first).toBeDefined();

    now += 10_000;
    await api(server, 'GET', v1('/auth/me'), { token: secret });
    expect(lastUsed()).toBe(first); // throttled

    now += 60_000;
    await api(server, 'GET', v1('/auth/me'), { token: secret });
    expect(lastUsed()).not.toBe(first);
  });
});

describe('user administration', () => {
  it('supports CRUD guarded by users.manage and never exposes credentials', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const operator = await createUserAndLogin(server, 'operator');

    expect((await api(server, 'GET', v1('/users'), { cookie: operator.cookie })).status).toBe(403);
    expect((await api(server, 'GET', v1('/users'))).status).toBe(401);

    const created = await api<User>(server, 'POST', v1('/users'), {
      cookie: admin.cookie,
      body: { name: 'Erin', role: 'programmer', pin: '7777' },
    });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toMatch(/7777|hash/i);

    const dup = await api(server, 'POST', v1('/users'), {
      cookie: admin.cookie,
      body: { name: 'erin', role: 'operator', pin: '8888' },
    });
    expect(dup.status).toBe(409);

    const patched = await api<User>(server, 'PATCH', v1(`/users/${created.body.id}`), {
      cookie: admin.cookie,
      body: { role: 'operator', pin: '9999' },
    });
    expect(patched.body.role).toBe('operator');
    const login = await api(server, 'POST', v1('/auth/login'), {
      body: { name: 'Erin', pin: '9999' },
    });
    expect(login.status).toBe(200);
    expect(
      (await api(server, 'POST', v1('/auth/login'), { body: { name: 'Erin', pin: '7777' } }))
        .status,
    ).toBe(401);

    const list = await api<User[]>(server, 'GET', v1('/users'), { cookie: admin.cookie });
    expect(list.body.map((u) => u.name)).toContain('Erin');

    expect(
      (await api(server, 'DELETE', v1(`/users/${created.body.id}`), { cookie: admin.cookie }))
        .status,
    ).toBe(204);
    expect(
      (await api(server, 'GET', v1(`/users/${created.body.id}`), { cookie: admin.cookie })).status,
    ).toBe(404);
  });

  it('protects the last admin and refuses self-deletion', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const demote = await api<ErrorBody>(server, 'PATCH', v1(`/users/${admin.userId}`), {
      cookie: admin.cookie,
      body: { role: 'operator' },
    });
    expect(demote.status).toBe(409);
    const disable = await api(server, 'PATCH', v1(`/users/${admin.userId}`), {
      cookie: admin.cookie,
      body: { disabled: true },
    });
    expect(disable.status).toBe(409);
    const del = await api(server, 'DELETE', v1(`/users/${admin.userId}`), { cookie: admin.cookie });
    expect(del.status).toBe(409);
  });

  it('applies role permission overrides immediately, but admins keep users.manage', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const operator = await createUserAndLogin(server, 'operator');

    const before = await api(server, 'POST', v1('/commands/output.setChannelTest'), {
      cookie: operator.cookie,
      body: { universe: 1, channel: 1, value: 10 },
    });
    expect(before.status).toBe(403);

    const set = await api<{ effective: { operator: string[]; admin: string[] } }>(
      server,
      'PUT',
      v1('/roles/permissions'),
      {
        cookie: admin.cookie,
        body: { operator: { 'output.configure': true }, admin: { 'users.manage': false } },
      },
    );
    expect(set.status).toBe(200);
    expect(set.body.effective.operator).toContain('output.configure');
    expect(set.body.effective.admin).toContain('users.manage');

    const after = await api(server, 'POST', v1('/commands/output.setChannelTest'), {
      cookie: operator.cookie,
      body: { universe: 1, channel: 1, value: 10 },
    });
    expect(after.status).toBe(200);

    const get = await api<{ overrides: unknown }>(server, 'GET', v1('/roles/permissions'), {
      cookie: admin.cookie,
    });
    expect(get.body.overrides).toMatchObject({ operator: { 'output.configure': true } });
  });
});
