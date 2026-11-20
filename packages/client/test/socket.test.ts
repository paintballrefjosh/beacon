import {
  BeaconError,
  outputSetChannelTest,
  showCreate,
  systemPing,
  venueCreate,
} from '@beacon/core';
import type { ShowChangeEvent } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { BeaconSocket, decodeOutputFrame } from '../src/index.js';
import type { ConnectionState, WebSocketLike } from '../src/index.js';
import { disposeAll, signedInClient, startServer, tokenClient, waitFor } from './harness.js';
import type { Harness } from './harness.js';

const sockets: BeaconSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await disposeAll();
});

function track(socket: BeaconSocket): BeaconSocket {
  sockets.push(socket);
  return socket;
}

async function connected(harness: Harness, role: 'admin' | 'operator' = 'admin') {
  const admin = await signedInClient(harness, 'admin', 'root');
  const { client, id } = await tokenClient(harness, admin, { role });
  const socket = track(client.createSocket({ reconnect: { minDelayMs: 20, maxDelayMs: 100 } }));
  const states: ConnectionState[] = [];
  socket.onState((s) => states.push(s));
  socket.connect();
  await waitFor(() => socket.state === 'open', 5000, 'socket open');
  return { admin, client, socket, states, tokenId: id };
}

/** Terminate every client connection from the server side (a dropped network). */
function dropConnections(harness: Harness): void {
  for (const client of harness.server.app.websocketServer.clients) client.terminate();
}

describe('BeaconSocket', () => {
  it('connects, receives engine.stats and typed events, and unsubscribes', async () => {
    const harness = await startServer();
    const { admin, socket, states } = await connected(harness);
    expect(states).toEqual(['connecting', 'open']);

    const stats: unknown[] = [];
    const offStats = socket.subscribe('engine.stats', (data) => stats.push(data));
    await waitFor(() => stats.length > 0, 3000, 'engine.stats');
    offStats();

    const changes: ShowChangeEvent[] = [];
    const off = socket.subscribe('show.changes', (event) => changes.push(event));
    // Give the subscribe message time to land before the change is made.
    await socket.command(systemPing, {});
    const venue = await admin.command(venueCreate, { name: 'Hall' });
    await waitFor(() => changes.find((c) => c.entity === 'venue'), 3000, 'venue change event');
    const event = changes.find((c) => c.entity === 'venue');
    expect(event?.op).toBe('create');
    expect(event?.ids).toEqual([venue.id]);
    expect(event?.actor.displayName).toBe('root');

    off();
    await socket.command(systemPing, {});
    const count = changes.length;
    await admin.command(showCreate, { name: 'After', venueId: venue.id });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(changes.length).toBe(count);
  });

  it('streams output frames and runs typed commands over the socket', async () => {
    const harness = await startServer();
    const { socket } = await connected(harness);
    const frames: Uint8Array[] = [];
    socket.subscribe('output:1', (frame) => frames.push(decodeOutputFrame(frame).data));
    await waitFor(() => frames.length > 0, 3000, 'first output frame');

    const result = await socket.command(outputSetChannelTest, {
      universe: 1,
      channel: 5,
      value: 200,
    });
    expect(result).toEqual({ universe: 1, channel: 5, value: 200 });
    const lit = await waitFor(() => frames.find((f) => f[4] === 200), 3000, 'channel 5 = 200');
    expect(lit.length).toBe(512);

    const byName = await socket.commandByName('system.ping', { echo: 'ws' });
    expect(byName.echo).toBe('ws');
  });

  it('maps command errors to BeaconError', async () => {
    const harness = await startServer();
    const { socket } = await connected(harness, 'operator');
    const forbidden = await socket
      .command(outputSetChannelTest, { universe: 1, channel: 1, value: 1 })
      .catch((e: unknown) => e);
    expect(BeaconError.is(forbidden)).toBe(true);
    expect((forbidden as BeaconError).code).toBe('FORBIDDEN');

    const invalid = await socket.rawCommand('venue.create', { name: '' }).catch((e: unknown) => e);
    expect((invalid as BeaconError).code).toBeDefined();
  });

  it('reports refused subscriptions', async () => {
    const harness = await startServer();
    const { socket } = await connected(harness, 'operator');
    const refused: string[] = [];
    socket.on('subscriptionError', ({ topic, error }) => refused.push(`${topic}:${error.code}`));
    socket.subscribe('audit', () => undefined);
    await waitFor(() => refused.length > 0, 3000, 'subscription error');
    expect(refused).toEqual(['audit:FORBIDDEN']);
  });

  it('reads timecode sources and receives timecode events', async () => {
    const harness = await startServer();
    const { admin, socket } = await connected(harness);
    const seen: { id: string; running: boolean }[] = [];
    socket.subscribe('timecode', (status) => seen.push(status));
    await waitFor(() => seen.some((s) => s.id === 'internal'), 3000, 'initial timecode status');
    expect(await admin.timecodeSources()).toMatchObject([{ id: 'internal', running: false }]);
    const started = await admin.commandByName('timecode.internal.start', {
      frame: '00:00:05:00',
      rate: 25,
    });
    expect(started).toMatchObject({ running: true, rate: 25 });
    await waitFor(() => seen.some((s) => s.running), 3000, 'running timecode event');
    await admin.commandByName('timecode.internal.stop', {});
  });

  it('reconnects with backoff and re-subscribes its topics', async () => {
    const harness = await startServer();
    const { socket, states } = await connected(harness);
    const stats: unknown[] = [];
    socket.subscribe('engine.stats', (data) => stats.push(data));
    await waitFor(() => stats.length > 0, 3000, 'engine.stats');

    dropConnections(harness);
    await waitFor(() => states.includes('reconnecting'), 3000, 'reconnecting state');
    await waitFor(() => socket.state === 'open', 5000, 'socket reopened');
    expect(states.filter((s) => s === 'open').length).toBe(2);

    // Stats flow again without the caller subscribing a second time.
    const before = stats.length;
    await waitFor(() => stats.length > before + 1, 3000, 'stats after reconnect');
    // And commands work on the new connection.
    expect((await socket.command(systemPing, {})).pong).toBe(true);
  });

  it('emits unauthorized (close code 4401) when the token is revoked', async () => {
    const harness = await startServer();
    const { admin, socket, tokenId } = await connected(harness);
    let unauthorized = 0;
    socket.on('unauthorized', () => unauthorized++);
    await admin.request('DELETE', `/tokens/${tokenId}`);
    await waitFor(() => unauthorized > 0, 5000, 'unauthorized event');
    expect(socket.state).toBe('closed');
    // It does not try to reconnect.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(socket.state).toBe('closed');
    expect(unauthorized).toBe(1);
  });

  it('emits unauthorized when the upgrade is rejected (bad token)', async () => {
    const harness = await startServer();
    const client = harness.client();
    client.setToken('bcn_not-a-real-token');
    const socket = track(client.createSocket({ reconnect: { minDelayMs: 20, maxDelayMs: 50 } }));
    let unauthorized = 0;
    socket.on('unauthorized', () => unauthorized++);
    socket.connect();
    await waitFor(() => unauthorized > 0, 5000, 'unauthorized event');
    expect(socket.state).toBe('closed');
  });

  it('works with a cookie session through a header-capable WebSocket (Node ws)', async () => {
    const harness = await startServer();
    const client = await signedInClient(harness, 'operator');
    const socket = track(
      client.createSocket({
        webSocketFactory: (url, { cookie }) =>
          new WebSocket(url, { headers: cookie ? { cookie } : {} }),
      }),
    );
    socket.connect();
    await waitFor(() => socket.state === 'open', 5000, 'cookie socket open');
    expect((await socket.command(systemPing, {})).pong).toBe(true);
  });
});

/** A scripted WebSocket for deterministic timing tests. */
class FakeSocket implements WebSocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  readonly sent: string[] = [];
  readonly #listeners: Record<string, ((event: never) => void)[]> = {};

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: never) => void): void {
    (this.#listeners[type] ??= []).push(listener);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.#fire('open', {});
  }

  message(value: unknown): void {
    this.#fire('message', { data: JSON.stringify(value) });
  }

  drop(code = 1006): void {
    this.readyState = 3;
    this.#fire('close', { code, reason: '' });
  }

  #fire(type: string, event: unknown): void {
    for (const listener of this.#listeners[type] ?? []) listener(event as never);
  }
}

describe('BeaconSocket timing (scripted socket)', () => {
  const make = (options: ConstructorParameters<typeof BeaconSocket>[0] = {}) => {
    FakeSocket.instances = [];
    return track(
      new BeaconSocket({
        url: 'ws://test/api/v1/ws',
        webSocketFactory: (url) => new FakeSocket(url),
        random: () => 0,
        reconnect: { minDelayMs: 10, maxDelayMs: 40, factor: 2, jitter: 0.5 },
        ...options,
      }),
    );
  };

  it('grows the retry delay exponentially, caps it and applies jitter', () => {
    const socket = make();
    expect([0, 1, 2, 3, 4].map((n) => socket.retryDelay(n))).toEqual([10, 20, 40, 40, 40]);
    const jittered = make({ random: () => 1 });
    expect([0, 1, 2, 5].map((n) => jittered.retryDelay(n))).toEqual([5, 10, 20, 20]);
  });

  it('times out commands that get no answer and matches results by id', async () => {
    const socket = make({ commandTimeoutMs: 50 });
    socket.connect();
    FakeSocket.instances[0]?.open();

    const slow = socket.rawCommand('system.ping', {});
    await expect(slow).rejects.toMatchObject({ code: 'INTERNAL', details: { timeout: true } });

    const fast = socket.rawCommand('system.ping', {});
    const sent = JSON.parse(FakeSocket.instances[0]?.sent.at(-1) ?? '{}') as { id: string };
    FakeSocket.instances[0]?.message({
      type: 'result',
      id: sent.id,
      ok: true,
      output: { pong: 1 },
    });
    await expect(fast).resolves.toEqual({ pong: 1 });
  });

  it('queues commands while connecting and fails sent ones when the connection drops', async () => {
    const socket = make();
    socket.connect();
    const queued = socket.rawCommand('system.ping', { echo: 'queued' });
    const first = FakeSocket.instances[0];
    expect(first?.sent).toEqual([]);
    first?.open();
    expect(first?.sent.length).toBe(1);
    const inFlight = socket.rawCommand('system.ping', { echo: 'in-flight' });
    first?.drop();
    await expect(inFlight).rejects.toMatchObject({ code: 'INTERNAL' });
    queued.catch(() => undefined);
    // queued was already sent on open, so it failed as well
    await expect(queued).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('re-sends subscriptions on every new connection and rejects commands once closed', async () => {
    const socket = make();
    socket.subscribe('engine.stats', () => undefined);
    socket.connect();
    const first = FakeSocket.instances[0];
    first?.open();
    expect(JSON.parse(first?.sent[0] ?? '{}')).toMatchObject({
      type: 'subscribe',
      topics: ['engine.stats'],
    });
    first?.drop();
    await waitFor(() => FakeSocket.instances.length === 2, 2000, 'second connection');
    const second = FakeSocket.instances[1];
    second?.open();
    expect(JSON.parse(second?.sent[0] ?? '{}')).toMatchObject({
      type: 'subscribe',
      topics: ['engine.stats'],
    });
    socket.close();
    await expect(socket.rawCommand('system.ping', {})).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(socket.state).toBe('closed');
  });

  it('stops reconnecting on close code 4401', () => {
    const socket = make();
    let unauthorized = 0;
    socket.on('unauthorized', () => unauthorized++);
    socket.connect();
    FakeSocket.instances[0]?.open();
    FakeSocket.instances[0]?.drop(4401);
    expect(unauthorized).toBe(1);
    expect(socket.state).toBe('closed');
  });

  it('validates incoming events with the core schemas', () => {
    const socket = make();
    const errors: BeaconError[] = [];
    socket.on('error', (error) => errors.push(error));
    const seen: unknown[] = [];
    socket.subscribe('engine.events', (event) => seen.push(event));
    socket.connect();
    const ws = FakeSocket.instances[0];
    ws?.open();
    ws?.message({ type: 'event', topic: 'engine.events', data: { type: 'bogus' } });
    ws?.message({
      type: 'event',
      topic: 'engine.events',
      data: { type: 'error', message: 'boom', fatal: false },
    });
    expect(seen).toEqual([{ type: 'error', message: 'boom', fatal: false }]);
    expect(errors.length).toBe(1);
  });
  it('delivers tempo events of the playback topic to `tempo` handlers only', () => {
    const socket = make();
    const playback: unknown[] = [];
    const tempo: unknown[] = [];
    socket.subscribe('playback', (event) => playback.push(event));
    socket.subscribe('tempo', (event) => tempo.push(event));
    socket.connect();
    const ws = FakeSocket.instances[0];
    ws?.open();
    const subscribed = (ws?.sent ?? []).map((m) => JSON.parse(m) as { topics: string[] });
    expect(subscribed.flatMap((m) => m.topics)).toEqual(['playback']);

    ws?.message({
      type: 'event',
      topic: 'playback',
      data: { type: 'tempo', tempo: { bpm: 128, beatPhase: 0.25 } },
    });
    expect(tempo).toEqual([{ type: 'tempo', tempo: { bpm: 128, beatPhase: 0.25 } }]);
    expect(playback).toHaveLength(0);
  });
  it('splits the playback topic: masters events go to `masters` handlers only', () => {
    const socket = make();
    const playback: unknown[] = [];
    const masters: unknown[] = [];
    const offPlayback = socket.subscribe('playback', (event) => playback.push(event));
    const offMasters = socket.subscribe('masters', (event) => masters.push(event));
    socket.connect();
    const ws = FakeSocket.instances[0];
    ws?.open();
    // Both client topics are the server's `playback` topic.
    const subscribed = (ws?.sent ?? []).map((m) => JSON.parse(m) as { topics: string[] });
    expect(subscribed.flatMap((m) => m.topics)).toEqual(['playback']);

    ws?.message({
      type: 'event',
      topic: 'playback',
      data: { type: 'masters', grandMaster: 0.5, blackout: true },
    });
    ws?.message({
      type: 'event',
      topic: 'playback',
      data: { cuelistId: '018f0000-0000-7000-8000-000000000000', activeCue: '1', progress: 1 },
    });
    expect(masters).toEqual([{ type: 'masters', grandMaster: 0.5, blackout: true }]);
    expect(playback).toHaveLength(1);

    // The server topic is only dropped once neither view is subscribed.
    const before = ws?.sent.length ?? 0;
    offPlayback();
    expect(ws?.sent.length).toBe(before);
    offMasters();
    expect(JSON.parse(ws?.sent.at(-1) ?? '{}')).toMatchObject({
      type: 'unsubscribe',
      topics: ['playback'],
    });
  });
});
