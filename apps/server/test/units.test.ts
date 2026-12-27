import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BeaconError } from '@beacon/core';
import type { ShowChangeEvent } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FailureThrottle } from '../src/auth/throttle.js';
import { TokenBucketLimiter } from '../src/commands/rate-limit.js';
import { configFromEnv, defaultDataDir } from '../src/config.js';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { ChangeEmitter, EventBus } from '../src/events/bus.js';
import { AuditStore, redactInput } from '../src/system/audit-store.js';
import { SystemDb } from '../src/system/system-db.js';
import { createAdminCommand, runCli } from '../src/cli.js';
import { createServer } from '../src/server.js';
import { api, disposeAll, makeTempDir, v1 } from './helpers.js';

afterEach(disposeAll);

describe('defaultDataDir (SPEC §13)', () => {
  it('follows OS conventions', () => {
    const home = '/home/pat';
    expect(defaultDataDir({ platform: 'linux', env: {}, home })).toBe(
      '/home/pat/.local/share/beacon',
    );
    expect(defaultDataDir({ platform: 'linux', env: { XDG_DATA_HOME: '/data/xdg' }, home })).toBe(
      '/data/xdg/beacon',
    );
    expect(defaultDataDir({ platform: 'linux', env: { XDG_DATA_HOME: '' }, home })).toBe(
      '/home/pat/.local/share/beacon',
    );
    expect(defaultDataDir({ platform: 'darwin', env: {}, home })).toBe(
      '/home/pat/Library/Application Support/Beacon',
    );
    expect(
      defaultDataDir({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\pat\\AppData\\Roaming' },
        home: 'C:\\Users\\pat',
      }),
    ).toMatch(/AppData[\\/]Roaming[\\/]Beacon$/);
    expect(defaultDataDir({ platform: 'win32', env: {}, home: 'C:\\Users\\pat' })).toMatch(
      /AppData[\\/]Roaming[\\/]Beacon$/,
    );
  });
});

describe('configFromEnv', () => {
  it('reads BEACON_* variables, leaving host/port unset by default', () => {
    expect(configFromEnv({ BEACON_DATA_DIR: '/srv/beacon' })).toMatchObject({
      dataDir: '/srv/beacon',
      host: undefined,
      port: undefined,
      logLevel: 'info',
    });
    expect(
      configFromEnv({
        BEACON_DATA_DIR: '/d',
        BEACON_HOST: '0.0.0.0',
        BEACON_PORT: '9000',
        BEACON_LOG_LEVEL: 'debug',
      }),
    ).toEqual({ dataDir: '/d', host: '0.0.0.0', port: 9000, logLevel: 'debug' });
  });

  it('lets explicit overrides win and rejects bad ports', () => {
    expect(configFromEnv({ BEACON_PORT: '1' }, { port: '2', dataDir: '/x' })).toMatchObject({
      port: 2,
      dataDir: '/x',
    });
    expect(() => configFromEnv({ BEACON_PORT: 'abc' })).toThrow(/Invalid port/);
    expect(() => configFromEnv({ BEACON_PORT: '70000' })).toThrow(/Invalid port/);
  });
});

describe('listen defaults', () => {
  it('binds to loopback unless the network.host setting says otherwise', async () => {
    const dataDir = makeTempDir();
    const first = createServer({ dataDir, logLevel: 'silent', port: 0 });
    const url = await first.listen();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect((await fetch(`${url}/api/v1/health`)).status).toBe(200);
    const address = first.app.server.address();
    expect(typeof address === 'object' && address?.address).toBe('127.0.0.1');
    first.services.system.settings.set('network.host', '0.0.0.0');
    await first.close();

    const second = createServer({ dataDir, logLevel: 'silent', port: 0 });
    await second.listen();
    const bound = second.app.server.address();
    expect(typeof bound === 'object' && bound?.address).toBe('0.0.0.0');
    await second.close();

    // An explicit host option wins over the stored setting.
    const third = createServer({ dataDir, logLevel: 'silent', port: 0, host: '127.0.0.1' });
    await third.listen();
    const explicit = third.app.server.address();
    expect(typeof explicit === 'object' && explicit?.address).toBe('127.0.0.1');
    await third.close();
  });
});

describe('FailureThrottle', () => {
  it('locks out with exponentially growing delays and forgets after a while', () => {
    let now = 0;
    const throttle = new FailureThrottle({
      threshold: 2,
      baseDelayMs: 1000,
      maxDelayMs: 3000,
      forgetAfterMs: 60_000,
      now: () => now,
    });
    throttle.fail('k');
    expect(() => throttle.check('k')).not.toThrow();
    throttle.fail('k'); // locked 1 s
    expect(() => throttle.check('k')).toThrow(BeaconError);
    try {
      throttle.check('k');
    } catch (error) {
      expect((error as BeaconError).code).toBe('RATE_LIMITED');
      expect((error as BeaconError).details).toEqual({ retryAfterSec: 1 });
    }
    now += 1001;
    expect(() => throttle.check('k')).not.toThrow();
    throttle.fail('k'); // 2 s
    now += 1999;
    expect(() => throttle.check('k')).toThrow();
    now += 2;
    throttle.fail('k'); // 4 s, capped at 3 s
    now += 3001;
    expect(() => throttle.check('k')).not.toThrow();
    // Other keys are independent; success clears; old failures are forgotten.
    expect(() => throttle.check('other')).not.toThrow();
    throttle.fail('k');
    throttle.succeed('k');
    expect(() => throttle.check('k')).not.toThrow();
    throttle.fail('x');
    throttle.fail('x');
    now += 61_000;
    expect(() => throttle.check('x')).not.toThrow();
  });

  it('counts attempts in progress towards the lockout', () => {
    let now = 0;
    const throttle = new FailureThrottle({
      threshold: 2,
      baseDelayMs: 1000,
      maxDelayMs: 3000,
      forgetAfterMs: 60_000,
      now: () => now,
    });
    const first = throttle.begin('k');
    const second = throttle.begin('k');
    expect(() => throttle.begin('k')).toThrow(BeaconError);
    expect(() => throttle.begin('other')).not.toThrow();
    throttle.fail('k');
    first();
    first(); // ending twice frees only one
    expect(() => throttle.begin('k')).toThrow();
    throttle.fail('k');
    second();
    now += 1001; // the lockout passed: one at a time
    const third = throttle.begin('k');
    expect(() => throttle.begin('k')).toThrow();
    throttle.succeed('k');
    third();
    expect(() => throttle.begin('k')).not.toThrow();
  });
});

describe('TokenBucketLimiter', () => {
  it('allows bursts, refills over time and reports when to retry', () => {
    let now = 0;
    const limiter = new TokenBucketLimiter({ capacity: 2, refillPerSec: 1, now: () => now });
    expect(limiter.take('a').ok).toBe(true);
    expect(limiter.take('a').ok).toBe(true);
    const denied = limiter.take('a');
    expect(denied).toEqual({ ok: false, retryAfterMs: 1000 });
    expect(limiter.take('b').ok).toBe(true); // separate bucket
    now += 500;
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterMs: 500 });
    now += 500;
    expect(limiter.take('a').ok).toBe(true);
    now += 60_000; // refill is capped at capacity
    expect([limiter.take('a').ok, limiter.take('a').ok, limiter.take('a').ok]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe('redactInput', () => {
  it('masks secret-looking keys at any depth and keeps everything else', () => {
    expect(
      redactInput({
        name: 'Ann',
        pin: '1234',
        newPin: '5',
        password: 'p',
        currentPassword: 'p',
        secret: 's',
        token: 't',
        apiToken: 't',
        authorization: 'Bearer x',
        tokenId: 'keep-me',
        mapping: 'keep-me-too',
        level: 0.5,
        nested: [{ passphrase: 'x', ok: true }],
      }),
    ).toEqual({
      name: 'Ann',
      pin: '[redacted]',
      newPin: '[redacted]',
      password: '[redacted]',
      currentPassword: '[redacted]',
      secret: '[redacted]',
      token: '[redacted]',
      apiToken: '[redacted]',
      authorization: '[redacted]',
      tokenId: 'keep-me',
      mapping: 'keep-me-too',
      level: 0.5,
      nested: [{ passphrase: '[redacted]', ok: true }],
    });
  });

  it('copes with odd inputs', () => {
    expect(redactInput(undefined)).toBeUndefined();
    expect(redactInput(null)).toBeNull();
    expect(redactInput('x')).toBe('x');
    expect(redactInput({ f: () => 1, n: Number.NaN, u: undefined, big: 10n })).toEqual({
      f: null,
      n: null,
      u: null,
      big: null,
    });
    expect(redactInput({ blob: 'x'.repeat(20_000) })).toEqual({ truncated: true });
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(JSON.stringify(redactInput(cyclic))).toContain('too deep');
  });
});

describe('ChangeEmitter', () => {
  it('stamps time and a per-show revision, and validates against the core schema', () => {
    const bus = new EventBus();
    const seen: ShowChangeEvent[] = [];
    bus.subscribe((e) => seen.push(e.data as ShowChangeEvent));
    const emitter = new ChangeEmitter(bus, () => Date.parse('2026-11-16T00:00:00.000Z'));
    const base = {
      entity: 'cue' as const,
      op: 'update' as const,
      ids: ['c1'],
      patch: [],
      actor: { kind: 'user' as const, id: 'u', displayName: 'U', via: 'ui' as const },
    };
    const a = '018f0000-0000-7000-8000-00000000000a';
    const b = '018f0000-0000-7000-8000-00000000000b';
    emitter.emit({ ...base, showId: a as never });
    emitter.emit({ ...base, showId: a as never });
    emitter.emit({ ...base, showId: b as never });
    emitter.emit(base);
    expect(seen.map((e) => e.revision)).toEqual([1, 2, 1, undefined]);
    expect(seen[0]?.at).toBe('2026-11-16T00:00:00.000Z');
    expect(() => emitter.emit({ ...base, ids: [] })).toThrow();
  });

  it('isolates listener errors', () => {
    const errors: unknown[] = [];
    const bus = new EventBus((e) => errors.push(e));
    const received: unknown[] = [];
    bus.subscribe(() => {
      throw new Error('bad listener');
    });
    bus.subscribe((e) => received.push(e.data));
    bus.publish({ topic: 'x', data: 1 });
    expect(received).toEqual([1]);
    expect(errors).toHaveLength(1);
  });
});

describe('FakeEngine', () => {
  it('applies overrides unscaled, tracks the masters, and returns copies', () => {
    const engine = new FakeEngine();
    engine.setChannel(1, 1, 255);
    engine.setChannel(1, 512, 100);
    engine.setGrandMaster(0.5);
    const frame = engine.getUniverse(1);
    expect(frame).toHaveLength(512);
    // A channel test is a raw override: masters and blackout do not touch it (as in the engine).
    expect([frame[0], frame[511]]).toEqual([255, 100]);
    frame[0] = 0;
    expect(engine.getUniverse(1)[0]).toBe(255);
    engine.setBlackout(true);
    expect(engine.getUniverse(1)[0]).toBe(255);
    engine.setBlackout(false);
    engine.setChannel(1, 1, null);
    engine.setChannel(1, 512, null);
    expect(engine.getUniverse(1).every((b) => b === 0)).toBe(true);
    expect(engine.stats()).toMatchObject({
      grandMaster: 0.5,
      blackout: false,
      channelOverrides: 0,
    });
  });
});

describe('create-admin CLI', () => {
  const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
  };

  it('creates an admin that can sign in, and refuses duplicates and weak credentials', async () => {
    const dataDir = makeTempDir();
    const { io, out, err } = capture();
    expect(await createAdminCommand({ dataDir, name: 'Root', pin: '1234' }, io)).toBe(0);
    expect(out[0]).toMatch(/Created admin "Root"/);

    expect(await createAdminCommand({ dataDir, name: 'root', pin: '9999' }, io)).toBe(1);
    expect(err.at(-1)).toMatch(/already exists/);
    expect(await createAdminCommand({ dataDir, name: 'Other', pin: '12' }, io)).toBe(1);
    expect(err.at(-1)).toMatch(/Invalid/);
    expect(await createAdminCommand({ dataDir, name: 'Other' }, io)).toBe(1);

    const server = createServer({ dataDir, logLevel: 'silent' });
    await server.app.ready();
    expect(server.services.auth.needsSetup()).toBe(false);
    const login = await api(server, 'POST', v1('/auth/login'), {
      body: { name: 'Root', pin: '1234' },
    });
    expect(login.status).toBe(200);
    const me = await api<{ actor: { role: string } }>(server, 'GET', v1('/auth/me'), {
      cookie: `beacon_session=${login.cookies[0]?.value}`,
    });
    expect(me.body.actor.role).toBe('admin');
    await server.close();

    const system = new SystemDb(dataDir);
    expect(system.audit.query({ command: 'user.create' })[0]?.actor.displayName).toBe(
      'beacon-server CLI',
    );
    system.close();
  });

  it('parses the command line', async () => {
    const dataDir = makeTempDir();
    const { io, out, err } = capture();
    expect(await runCli(['--help'], {}, io)).toBe(0);
    expect(out.join('\n')).toContain('create-admin');
    expect(await runCli(['bogus'], {}, io)).toBe(2);
    expect(await runCli(['create-admin', '--data-dir', dataDir], {}, io)).toBe(2); // no --name
    expect(await runCli(['--nope'], {}, io)).toBe(2);
    expect(await runCli(['create-admin', '--name', 'Lee'], { BEACON_DATA_DIR: dataDir }, io)).toBe(
      1,
    ); // no secret
    expect(
      await runCli(
        ['create-admin', '--name', 'Lee'],
        { BEACON_DATA_DIR: dataDir, BEACON_ADMIN_PIN: '2468' },
        io,
      ),
    ).toBe(0);
    expect(
      await runCli(
        ['create-admin', '--name', 'Sam', '--password', 'a long one', '--data-dir', dataDir],
        {},
        io,
      ),
    ).toBe(0);
    expect(err.length).toBeGreaterThan(0);
    const system = new SystemDb(dataDir);
    expect(system.users.list().map((u) => [u.name, u.role, u.credentialKind])).toEqual([
      ['Lee', 'admin', 'pin'],
      ['Sam', 'admin', 'password'],
    ]);
    // Credentials are hashed with argon2id.
    expect(system.users.getByName('Lee')?.secretHash).toMatch(/^\$argon2id\$/);
    system.close();
  });
});

describe('reset-pin CLI', () => {
  const capture = (answers?: (string | undefined)[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    return {
      out,
      err,
      asked,
      io: {
        out: (l: string) => void out.push(l),
        err: (l: string) => void err.push(l),
        ...(answers
          ? {
              askSecret: (question: string) => {
                asked.push(question);
                return Promise.resolve(answers.shift());
              },
            }
          : {}),
      },
    };
  };
  const login = (server: ReturnType<typeof createServer>, name: string, pin: string) =>
    api(server, 'POST', v1('/auth/login'), { body: { name, pin } });

  it('works beside a running server: ends sessions and the lockout, and is audited', async () => {
    const dataDir = makeTempDir();
    const server = createServer({ dataDir, logLevel: 'silent' });
    await server.app.ready();
    try {
      await server.services.auth.createUser({
        name: 'Root',
        role: 'admin',
        credential: { kind: 'pin', secret: '1234' },
      });
      const cookie = `beacon_session=${(await login(server, 'Root', '1234')).cookies[0]?.value}`;
      expect((await api(server, 'GET', v1('/auth/me'), { cookie })).status).toBe(200);
      for (let i = 0; i < 5; i++) await login(server, 'Root', '0000');
      expect((await login(server, 'Root', '1234')).status).toBe(429);

      const { io, out } = capture();
      const args = ['reset-pin', '--name', 'root', '--pin', '86420', '--data-dir', dataDir];
      expect(await runCli(args, {}, io)).toBe(0);
      expect(out[0]).toMatch(/"Root" has a new PIN/);

      expect((await api(server, 'GET', v1('/auth/me'), { cookie })).status).toBe(401);
      expect((await login(server, 'Root', '1234')).status).toBe(401);
      expect((await login(server, 'Root', '86420')).status).toBe(200);
      const [entry] = server.services.system.audit.query({ command: 'user.setPin' });
      expect(entry?.actor.displayName).toBe('beacon-server CLI');
      expect(JSON.stringify(entry)).not.toContain('86420');
    } finally {
      await server.close();
    }
  });

  it('asks twice for the kind of secret the account has', async () => {
    const dataDir = makeTempDir();
    const quiet = capture().io;
    await createAdminCommand({ dataDir, name: 'Lee', pin: '1234' }, quiet);
    await createAdminCommand({ dataDir, name: 'Sam', password: 'a long one' }, quiet);
    const run = async (name: string, answers: (string | undefined)[]) => {
      const captured = capture(answers);
      const code = await runCli(
        ['reset-pin', '--name', name, '--data-dir', dataDir],
        {},
        captured.io,
      );
      return { ...captured, code };
    };
    const hashes = () => {
      const system = new SystemDb(dataDir);
      const list = system.users.list().map((u) => u.secretHash);
      system.close();
      return list;
    };

    const before = hashes();
    expect((await run('Lee', ['5678', '5679'])).err[0]).toMatch(/not the same/);
    expect((await run('Lee', ['12', '12'])).err[0]).toMatch(/Nothing was changed/);
    expect((await run('Lee', [undefined])).code).toBe(1);
    expect((await run('Sam', ['short', 'short'])).code).toBe(1);
    expect(hashes()).toEqual(before);

    const lee = await run('Lee', ['5678', '5678']);
    expect([lee.code, lee.asked[0]]).toEqual([0, expect.stringContaining('New PIN for Lee')]);
    const sam = await run('Sam', ['another long one', 'another long one']);
    expect([sam.code, sam.asked[0]]).toEqual([0, expect.stringContaining('New password for Sam')]);
    const after = hashes();
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });

  it('says what is wrong, and never makes a new data folder', async () => {
    const dataDir = makeTempDir();
    const { io, err } = capture();
    const run = (...args: string[]) =>
      runCli(['reset-pin', '--data-dir', dataDir, ...args], {}, io);

    expect(await run('--name', 'Lee', '--pin', '5678')).toBe(1);
    expect(err.at(-1)).toMatch(/no Beacon data/);
    expect(existsSync(join(dataDir, 'system.sqlite'))).toBe(false);

    await createAdminCommand({ dataDir, name: 'Lee', pin: '1234' }, io);
    await createAdminCommand({ dataDir, name: 'Gone', pin: '1234' }, io);
    const system = new SystemDb(dataDir);
    system.users.update(system.users.getByName('Gone')?.id ?? '', { disabled: true });
    system.close();

    expect(await run()).toBe(2);
    expect(err.at(-1)).toMatch(/Lee \(admin\)\n {2}Gone \(admin, disabled\)/);
    expect(await run('--name', 'Nobody', '--pin', '5678')).toBe(1);
    expect(err.at(-1)).toMatch(/no account "Nobody"/);
    expect(await run('--name', 'Gone', '--pin', '5678')).toBe(1);
    expect(err.at(-1)).toMatch(/disabled/);
    expect(await run('--name', 'Lee')).toBe(2);
    expect(err.at(-1)).toMatch(/--pin/);
    expect(await run('--name', 'Lee', '--pin', '5678', '--password', 'a long one')).toBe(1);
  });
});

describe('AuditStore', () => {
  const entry = (at: string) => ({
    at,
    actor: { kind: 'system' as const, id: 't', displayName: 'Test', via: 'api' as const },
    command: 'system.ping',
    showId: null,
    ok: true,
  });
  const count = (db: SystemDb['db']) =>
    (db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n;

  it('writes in batches, before a read and on close', () => {
    const dir = makeTempDir();
    const system = new SystemDb(dir);
    const recorded = system.audit.record(entry('2026-01-01T00:00:00.000Z'));
    expect(count(system.db)).toBe(0);
    expect(system.audit.query()).toEqual([recorded]);
    expect(count(system.db)).toBe(1);
    system.audit.record(entry('2026-01-02T00:00:00.000Z'));
    system.close();
    const reopened = new SystemDb(dir);
    expect(count(reopened.db)).toBe(2);
    reopened.close();
  });

  it('deletes entries that are too old, then the oldest above the limit', () => {
    const system = new SystemDb(makeTempDir());
    const now = Date.parse('2026-06-30T00:00:00.000Z');
    const audit = new AuditStore(system.db, () => now, { keepDays: 10, maxEntries: 2 });
    for (const day of ['01', '25', '26', '27']) audit.record(entry(`2026-06-${day}T00:00:00.000Z`));
    audit.flush();
    while (audit.prune() > 0);
    expect(audit.query().map((e) => e.at.slice(8, 10))).toEqual(['27', '26']);
    system.close();
  });
});
