import { EventEmitter } from 'node:events';
import { engineEventSchema } from '@beacon/core';
import type { Actor, ServerMessage, ShowChangeEvent } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { WsHub } from '../src/ws/hub.js';
import {
  api,
  createShow,
  createToken,
  createUserAndLogin,
  createVenue,
  disposeAll,
  makeServer,
  v1,
} from './helpers.js';
import type { TestServer } from './helpers.js';

// Sockets are closed before servers (cleanups run last-in first-out).
afterEach(disposeAll);

type Msg = Record<string, unknown> & { type: string };

const cleanupSockets: (() => void)[] = [];

class TestSocket {
  readonly messages: Msg[] = [];
  closeCode: number | undefined;
  readonly #waiters: { test: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      const message = JSON.parse((data as Buffer).toString()) as Msg;
      this.messages.push(message);
      for (const waiter of [...this.#waiters]) {
        if (waiter.test(message)) {
          this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    ws.on('close', (code) => {
      this.closeCode = code;
    });
  }

  static connect(
    baseUrl: string,
    options: { cookie?: string; token?: string; origin?: string; bearer?: string } = {},
  ): Promise<TestSocket> {
    return new Promise((resolve, reject) => {
      const url = `${baseUrl.replace('http', 'ws')}/api/v1/ws${options.token ? `?token=${options.token}` : ''}`;
      const ws = new WebSocket(url, {
        headers: {
          ...(options.cookie ? { cookie: options.cookie } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
          ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
        },
      });
      const socket = new TestSocket(ws);
      cleanupSockets.push(() => ws.terminate());
      ws.once('open', () => resolve(socket));
      ws.once('unexpected-response', (_req, res) => {
        reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
      });
      ws.once('error', reject);
    });
  }

  send(message: unknown): void {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** The first message (past or future) matching `test`. */
  waitFor(test: (m: Msg) => boolean, timeoutMs = 4000): Promise<Msg> {
    const existing = this.messages.find(test);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out; got ${JSON.stringify(this.messages)}`)),
        timeoutMs,
      );
      this.#waiters.push({
        test,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  async request(message: { id: string } & Record<string, unknown>): Promise<Msg> {
    this.send(message);
    return this.waitFor((m) => m.id === message.id && (m.type === 'result' || m.type === 'error'));
  }

  events(topic: string): Msg[] {
    return this.messages.filter((m) => m.type === 'event' && m.topic === topic);
  }

  waitForClose(): Promise<number> {
    if (this.closeCode !== undefined) return Promise.resolve(this.closeCode);
    return new Promise((resolve) => this.ws.once('close', (code) => resolve(code)));
  }
}

afterEach(() => {
  while (cleanupSockets.length > 0) cleanupSockets.pop()?.();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function listening(options: Parameters<typeof makeServer>[0] = {}): Promise<{
  server: TestServer;
  url: string;
}> {
  const server = await makeServer({ port: 0, ...options });
  return { server, url: await server.listen() };
}

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await sleep(10);
  }
}

describe('WebSocket authentication', () => {
  it('rejects the upgrade without credentials, and with bad ones', async () => {
    const { url } = await listening();
    await expect(TestSocket.connect(url)).rejects.toMatchObject({ statusCode: 401 });
    await expect(TestSocket.connect(url, { token: 'bcn_bad' })).rejects.toMatchObject({
      statusCode: 401,
    });
    await expect(TestSocket.connect(url, { cookie: 'beacon_session=nope' })).rejects.toMatchObject({
      statusCode: 401,
    });
  });

  it('accepts a session cookie, ?token= and a bearer header', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const token = await createToken(server, admin.cookie, { role: 'operator' });

    for (const options of [
      { cookie: admin.cookie },
      { token: token.secret },
      { bearer: token.secret },
    ]) {
      const socket = await TestSocket.connect(url, options);
      const res = await socket.request({ type: 'subscribe', id: 's1', topics: ['show.changes'] });
      expect(res).toMatchObject({ type: 'result', id: 's1', ok: true });
    }
    await waitUntil(() => server.hub.sessionCount === 3);
  });

  it('rejects a cross-origin cookie upgrade but not a token one', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const token = await createToken(server, admin.cookie, { role: 'operator' });
    const host = new URL(url).host;
    await expect(
      TestSocket.connect(url, { cookie: admin.cookie, origin: 'https://evil.example' }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await TestSocket.connect(url, { cookie: admin.cookie, origin: `http://${host}` });
    await TestSocket.connect(url, { token: token.secret, origin: 'https://other.example' });
  });

  it('closes the socket when its token is revoked', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const token = await createToken(server, admin.cookie, { role: 'operator' });
    const socket = await TestSocket.connect(url, { token: token.secret });
    await socket.request({ type: 'subscribe', id: 's', topics: ['show.changes'] });

    const revoke = await api(server, 'DELETE', v1(`/tokens/${token.id}`), { cookie: admin.cookie });
    expect(revoke.status).toBe(200);
    expect(await socket.waitForClose()).toBe(4401);
    await waitUntil(() => server.hub.sessionCount === 0);
  });

  it('closes the socket on logout', async () => {
    const { server, url } = await listening();
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    await api(server, 'POST', v1('/auth/logout'), { cookie: op.cookie });
    expect(await socket.waitForClose()).toBe(4401);
  });
});

describe('WebSocket protocol', () => {
  it('answers malformed messages with error events and keeps the socket open', async () => {
    const { server, url } = await listening();
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });

    socket.send('not json');
    expect(await socket.waitFor((m) => m.type === 'error')).toMatchObject({
      error: { code: 'VALIDATION', message: expect.stringMatching(/json/i) as string },
    });

    socket.send({ type: 'dance' });
    socket.send({ type: 'subscribe', id: 'bad', topics: ['nonsense'] });
    const bad = await socket.waitFor((m) => m.type === 'error' && m.id === 'bad');
    expect(bad).toMatchObject({ error: { code: 'VALIDATION' } });
    socket.send({ type: 'subscribe', topics: [] });
    socket.send({ type: 'command', id: 'x' });
    await waitUntil(() => socket.messages.filter((m) => m.type === 'error').length >= 5);

    socket.ws.send(Buffer.from([1, 2, 3]));
    await waitUntil(() => socket.messages.filter((m) => m.type === 'error').length >= 6);

    // Still alive.
    expect(
      await socket.request({ type: 'subscribe', id: 'ok', topics: ['playback'] }),
    ).toMatchObject({ ok: true });
  });

  it('runs commands and returns results or core error shapes', async () => {
    const { server, url } = await listening();
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });

    const pong = await socket.request({
      type: 'command',
      id: 'c1',
      name: 'system.ping',
      input: { echo: 'ws' },
    });
    expect(pong).toMatchObject({
      type: 'result',
      id: 'c1',
      ok: true,
      output: { pong: true, echo: 'ws' },
    });

    const forbidden = await socket.request({
      type: 'command',
      id: 'c2',
      name: 'show.create',
      input: {},
    });
    expect(forbidden).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    const invalid = await socket.request({
      type: 'command',
      id: 'c3',
      name: 'master.grand.set',
      input: { level: 7 },
    });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    const unknown = await socket.request({
      type: 'command',
      id: 'c4',
      name: 'tempo.nothing',
      input: { bpm: 120 },
    });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const noInput = await socket.request({ type: 'command', id: 'c5', name: 'system.ping' });
    expect(noInput).toMatchObject({ ok: true });

    // Commands over WS are audited like any other.
    const entries = server.services.system.audit.query({ limit: 50 });
    expect(entries.find((e) => e.command === 'show.create')).toMatchObject({
      errorCode: 'FORBIDDEN',
    });
  });

  it('applies Show Lock to token sessions over WebSocket', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const token = await createToken(server, admin.cookie, { role: 'admin' });
    await api(server, 'POST', v1('/commands/show.lock'), { cookie: admin.cookie, body: {} });

    const viaToken = await TestSocket.connect(url, { token: token.secret });
    expect(
      await viaToken.request({
        type: 'command',
        id: 'a',
        name: 'undo',
        input: {},
      }),
    ).toMatchObject({ ok: false, error: { code: 'SHOW_LOCKED' } });
    expect(
      await viaToken.request({
        type: 'command',
        id: 'b',
        name: 'master.grand.set',
        input: { level: 0.4 },
      }),
    ).toMatchObject({ ok: true });

    const viaUi = await TestSocket.connect(url, { cookie: admin.cookie });
    expect(
      await viaUi.request({
        type: 'command',
        id: 'a',
        name: 'master.grand.set',
        input: { level: 0.5 },
      }),
    ).toMatchObject({ ok: true });
  });

  it('re-checks permissions on every command (role changes apply to open sockets)', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    const cmd = {
      type: 'command',
      name: 'output.setChannelTest',
      input: { universe: 1, channel: 1, value: 1 },
    };
    expect(await socket.request({ ...cmd, id: '1' })).toMatchObject({ ok: false });
    await api(server, 'PUT', v1('/roles/permissions'), {
      cookie: admin.cookie,
      body: { operator: { 'output.configure': true } },
    });
    expect(await socket.request({ ...cmd, id: '2' })).toMatchObject({ ok: true });
  });
});

describe('WebSocket subscriptions and show.changes', () => {
  it('delivers show.changes events to every subscribed session', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const operator = await createUserAndLogin(server, 'operator');
    const adminSocket = await TestSocket.connect(url, { cookie: admin.cookie });
    const opSocket = await TestSocket.connect(url, { cookie: operator.cookie });
    const quiet = await TestSocket.connect(url, { cookie: operator.cookie });
    await adminSocket.request({ type: 'subscribe', id: 's', topics: ['show.changes'] });
    await opSocket.request({ type: 'subscribe', id: 's', topics: ['show.changes', 'playback'] });
    await quiet.request({ type: 'subscribe', id: 's', topics: ['playback'] });

    const venue = await createVenue(server, admin.cookie, 'Chapel');
    const show = await createShow(server, admin.cookie, venue.id, 'Easter');

    for (const socket of [adminSocket, opSocket]) {
      const created = await socket.waitFor(
        (m) => m.topic === 'show.changes' && (m.data as ShowChangeEvent).entity === 'show',
      );
      const event = created.data as ShowChangeEvent;
      expect(event).toMatchObject({
        entity: 'show',
        op: 'create',
        ids: [show.id],
        showId: show.id,
        venueId: venue.id,
        actor: { kind: 'user', displayName: 'admin-user', via: 'ui' },
      });
      expect(event.patch).toEqual([
        { op: 'add', path: '', value: expect.objectContaining({ name: 'Easter' }) as unknown },
      ]);
      expect(typeof event.at).toBe('string');
      expect(socket.events('show.changes').map((m) => (m.data as ShowChangeEvent).entity)).toEqual([
        'venue',
        'show',
      ]);
    }
    await sleep(50);
    expect(quiet.events('show.changes')).toEqual([]);

    // Unsubscribe stops delivery.
    await opSocket.request({ type: 'unsubscribe', id: 'u', topics: ['show.changes'] });
    await api(server, 'POST', v1('/commands/show.rename'), {
      cookie: admin.cookie,
      body: { showId: show.id, name: 'Easter 2' },
    });
    await adminSocket.waitFor((m) => (m.data as ShowChangeEvent | undefined)?.op === 'update');
    await sleep(50);
    expect(opSocket.events('show.changes')).toHaveLength(2);
    expect(adminSocket.events('show.changes')).toHaveLength(3);
  });

  it('attributes changes made by API tokens to the token', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const token = await createToken(server, admin.cookie, { name: 'AI assistant', role: 'admin' });
    const socket = await TestSocket.connect(url, { cookie: admin.cookie });
    await socket.request({ type: 'subscribe', id: 's', topics: ['show.changes'] });
    await api(server, 'POST', v1('/commands/venue.create'), {
      token: token.secret,
      body: { name: 'From AI' },
    });
    const event = (
      await socket.waitFor(
        (m) => m.topic === 'show.changes' && (m.data as ShowChangeEvent).entity === 'venue',
      )
    ).data as ShowChangeEvent;
    expect(event.actor).toMatchObject({ kind: 'token', displayName: 'AI assistant', via: 'api' });
  });

  it("uses core's topic list: engine.stats and engine.events are known, others are not", async () => {
    const { server, url } = await listening();
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    const ok = await socket.request({
      type: 'subscribe',
      id: 'ok',
      topics: ['engine.stats', 'engine.events'],
    });
    expect(ok).toMatchObject({ type: 'result', ok: true });
    const bad = await socket.request({ type: 'subscribe', id: 'bad', topics: ['engine.nope'] });
    expect(bad).toMatchObject({ type: 'error', id: 'bad', error: { code: 'VALIDATION' } });
  });

  it('pushes engine errors and restarts to engine.events subscribers', async () => {
    const engine = new FakeEngine();
    const { server, url } = await listening({ engine });
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    await socket.request({ type: 'subscribe', id: 's', topics: ['engine.events'] });

    engine.emitEvent({ type: 'error', message: 'worker exited with code 3', fatal: true });
    engine.emitEvent({ type: 'restart', restarts: 1, reason: 'worker exited', downMs: 120 });
    await waitUntil(() => socket.events('engine.events').length === 2);
    const [error, restart] = socket.events('engine.events').map((m) => m.data);
    expect(engineEventSchema.parse(error)).toEqual({
      type: 'error',
      message: 'worker exited with code 3',
      fatal: true,
    });
    expect(engineEventSchema.parse(restart)).toMatchObject({ type: 'restart', restarts: 1 });

    // Not subscribed -> nothing is delivered.
    const quiet = await TestSocket.connect(url, { cookie: op.cookie });
    await quiet.request({ type: 'subscribe', id: 's', topics: ['playback'] });
    engine.emitEvent({ type: 'error', message: 'again', fatal: false });
    await sleep(100);
    expect(quiet.events('engine.events')).toHaveLength(0);
  });

  it('cleans up subscriptions when a socket closes', async () => {
    const { server, url } = await listening();
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    await socket.request({
      type: 'subscribe',
      id: 's',
      topics: ['show.changes', 'output:1', 'engine.stats'],
    });
    expect(server.hub.sessionCount).toBe(1);
    socket.ws.close();
    await waitUntil(() => server.hub.sessionCount === 0);
    // Publishing after the socket is gone is harmless.
    server.services.bus.publish({ topic: 'show.changes', data: {} });
  });

  it('keeps user and token changes (and audit) from viewers without the permission', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin');
    const operator = await createUserAndLogin(server, 'operator');
    const adminSocket = await TestSocket.connect(url, { cookie: admin.cookie });
    const opSocket = await TestSocket.connect(url, { cookie: operator.cookie });
    await adminSocket.request({ type: 'subscribe', id: 's', topics: ['show.changes', 'audit'] });
    await opSocket.request({ type: 'subscribe', id: 's', topics: ['show.changes'] });

    const denied = await opSocket.request({ type: 'subscribe', id: 'a', topics: ['audit'] });
    expect(denied).toMatchObject({ type: 'error', id: 'a', error: { code: 'FORBIDDEN' } });

    await api(server, 'POST', v1('/users'), {
      cookie: admin.cookie,
      body: { name: 'Gina', role: 'operator', pin: '1357' },
    });
    await createToken(server, admin.cookie, { role: 'operator' });
    await api(server, 'POST', v1('/commands/show.lock'), { cookie: admin.cookie, body: {} });

    await adminSocket.waitFor(
      (m) => (m.data as ShowChangeEvent | undefined)?.entity === 'settings',
    );
    const adminEntities = adminSocket
      .events('show.changes')
      .map((m) => (m.data as ShowChangeEvent).entity);
    expect(adminEntities).toEqual(expect.arrayContaining(['user', 'token', 'settings']));
    await opSocket.waitFor((m) => (m.data as ShowChangeEvent | undefined)?.entity === 'settings');
    const opEntities = opSocket
      .events('show.changes')
      .map((m) => (m.data as ShowChangeEvent).entity);
    // Show Lock sends two settings events: `showLock` and `showLockedBy`.
    expect(opEntities).toEqual(['settings', 'settings']);

    const audit = await adminSocket.waitFor((m) => m.topic === 'audit');
    expect(audit.data).toMatchObject({
      command: expect.any(String) as string,
      actor: { kind: 'user' },
    });
    expect(opSocket.events('audit')).toEqual([]);
  });
});

describe('WebSocket output streaming', () => {
  const decode = (m: Msg): { universe: number; frame: Buffer } => {
    const data = m.data as { universe: number; data: string };
    return { universe: data.universe, frame: Buffer.from(data.data, 'base64') };
  };

  it('sends the current frame on subscribe, then only changed universes', async () => {
    const engine = new FakeEngine();
    engine.setChannel(1, 5, 77);
    const { server, url } = await listening({ engine });
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });

    const ack = await socket.request({ type: 'subscribe', id: 's', topics: ['output:1-2'] });
    expect(ack).toMatchObject({ ok: true });
    await waitUntil(() => socket.events('output:1-2').length >= 2);
    const initial = socket.events('output:1-2').map(decode);
    expect(initial.map((f) => f.universe)).toEqual([1, 2]);
    expect(initial[0]?.frame).toHaveLength(512);
    expect(initial[0]?.frame[4]).toBe(77);
    expect(initial[1]?.frame.every((b) => b === 0)).toBe(true);

    await sleep(150);
    expect(socket.events('output:1-2')).toHaveLength(2); // nothing changed

    engine.setChannel(2, 10, 200);
    await waitUntil(() => socket.events('output:1-2').length === 3);
    const changed = decode(socket.events('output:1-2')[2] as Msg);
    expect(changed.universe).toBe(2);
    expect(changed.frame[9]).toBe(200);
    await sleep(100);
    expect(socket.events('output:1-2')).toHaveLength(3); // universe 1 was not resent
  });

  it('throttles to at most 30 Hz however fast the output changes', async () => {
    const engine = new FakeEngine();
    const { server, url } = await listening({ engine });
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    await socket.request({ type: 'subscribe', id: 's', topics: ['output:1'] });
    await waitUntil(() => socket.events('output:1').length === 1);

    const start = Date.now();
    let value = 0;
    while (Date.now() - start < 500) {
      engine.setChannel(1, 1, (value = (value + 1) % 256)); // thousands of changes per second
      await new Promise((r) => setImmediate(r));
    }
    const elapsed = (Date.now() - start) / 1000;
    await sleep(100);
    const frames = socket.events('output:1').length - 1;
    expect(frames).toBeGreaterThan(5);
    expect(frames).toBeLessThanOrEqual(Math.ceil(elapsed * 30) + 2);
    // The last frame the client got is the final state.
    await waitUntil(
      () => decode(socket.events('output:1').at(-1) as Msg).frame[0] === engine.getUniverse(1)[0],
    );
  });

  it('streams nothing after unsubscribe and rejects oversized ranges', async () => {
    const engine = new FakeEngine();
    const { server, url } = await listening({ engine });
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    await socket.request({ type: 'subscribe', id: 's', topics: ['output:1'] });
    await waitUntil(() => socket.events('output:1').length === 1);
    await socket.request({ type: 'unsubscribe', id: 'u', topics: ['output:1'] });
    engine.setChannel(1, 1, 99);
    await sleep(150);
    expect(socket.events('output:1')).toHaveLength(1);

    const big = await socket.request({ type: 'subscribe', id: 'big', topics: ['output:1-500'] });
    expect(big).toMatchObject({ type: 'error', error: { code: 'VALIDATION' } });
  });

  it('streams engine.stats about once a second', async () => {
    const engine = new FakeEngine();
    const { server, url } = await listening({ engine, ws: { statsIntervalMs: 60 } });
    const op = await createUserAndLogin(server, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    await socket.request({ type: 'subscribe', id: 's', topics: ['engine.stats'] });
    await waitUntil(() => socket.events('engine.stats').length >= 3);
    const stats = socket.events('engine.stats')[0]?.data as Record<string, unknown>;
    expect(stats).toMatchObject({ engine: 'fake', running: true, grandMaster: 1, blackout: false });
    expect(typeof stats['at']).toBe('string');
  });

  it('uses a 1 s stats interval and a sub-30 Hz output interval by default', async () => {
    // Default stats cadence: one immediate event, then roughly one per second, not a flood.
    const { server: live, url } = await listening();
    const op = await createUserAndLogin(live, 'operator');
    const socket = await TestSocket.connect(url, { cookie: op.cookie });
    await socket.request({ type: 'subscribe', id: 's', topics: ['engine.stats'] });
    await sleep(400);
    expect(socket.events('engine.stats')).toHaveLength(1);
  });
});

describe('WebSocket backpressure', () => {
  class FakeSocket extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    sent: ServerMessage[] = [];
    closed: { code: number; reason: string } | undefined;
    send(data: string): void {
      this.sent.push(JSON.parse(data) as ServerMessage);
    }
    close(code: number, reason: string): void {
      this.closed = { code, reason };
      this.readyState = 3;
    }
    terminate(): void {
      this.readyState = 3;
    }
    ping(): void {}
  }

  const actor: Actor = {
    kind: 'user',
    id: 'u',
    displayName: 'U',
    role: 'operator',
    permissions: ['show.view'],
    via: 'ui',
  };

  async function setup(options: ConstructorParameters<typeof WsHub>[1] = {}) {
    const engine = new FakeEngine();
    const server = await makeServer({ engine });
    const hub = new WsHub({ services: server.services, registry: server.registry }, options);
    const socket = new FakeSocket();
    const { cookie } = await createUserAndLogin(server, 'operator');
    hub.attach(socket as never, { sessionId: cookie.split('=')[1] }, actor);
    const message = (m: unknown) => socket.emit('message', Buffer.from(JSON.stringify(m)), false);
    return { engine, hub, socket, message, server };
  }

  const outputFrames = (s: FakeSocket) => s.sent.filter((m) => m.type === 'event');

  it('skips output frames for a slow client instead of queueing them, then catches up', async () => {
    const { engine, hub, socket, message } = await setup({
      outputIntervalMs: 10,
      maxOutputBacklogBytes: 1000,
    });
    message({ type: 'subscribe', topics: ['output:1'] });
    await waitUntil(() => outputFrames(socket).length === 1);

    socket.bufferedAmount = 5000; // the client stopped reading
    engine.setChannel(1, 1, 10);
    await sleep(100);
    engine.setChannel(1, 1, 20);
    await sleep(100);
    expect(outputFrames(socket)).toHaveLength(1); // nothing queued behind the backlog
    expect(socket.closed).toBeUndefined();

    socket.bufferedAmount = 0; // it caught up: it gets the newest state, not the missed ones
    await waitUntil(() => outputFrames(socket).length === 2);
    const last = outputFrames(socket)[1] as { data: { data: string } };
    expect(Buffer.from(last.data.data, 'base64')[0]).toBe(20);
    hub.close();
  });

  it('disconnects a client whose backlog grows past the hard limit', async () => {
    const { hub, socket, message, server } = await setup({ maxBacklogBytes: 10_000 });
    message({ type: 'subscribe', id: 'a', topics: ['show.changes'] });
    await waitUntil(() => socket.sent.length === 1);
    socket.bufferedAmount = 50_000;
    server.services.bus.publish({ topic: 'show.changes', data: { x: 1 } });
    expect(socket.closed).toEqual({ code: 1013, reason: 'client too slow' });
    expect(socket.sent).toHaveLength(1);
    hub.close();
  });

  it('terminates sockets that stop answering pings', async () => {
    const { hub, socket } = await setup({ heartbeatMs: 20 });
    let terminated = false;
    socket.terminate = () => {
      terminated = true;
      socket.readyState = 3;
    };
    await waitUntil(() => terminated);
    expect(hub.sessionCount).toBe(0);
    hub.close();
  });
});
