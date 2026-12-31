import {
  BeaconError,
  clientMessageSchema,
  flattenArtnetNodes,
  hasPermission,
  issuesFromZod,
  parseTopic,
  toBeaconError,
} from '@beacon/core';
import type { Actor, Permission, ServerMessage } from '@beacon/core';
import type { WebSocket } from 'ws';
import type { Credentials } from '../auth/auth-service.js';
import { AUTH_CHANGED_TOPIC } from '../events/bus.js';
import { ARTNET_TOPIC } from '../hardware/artnet-devices.js';
import type { BusEvent } from '../events/bus.js';
import type { RouteDeps } from '../http/deps.js';
import { FixtureStateSource } from '../playback/state-stream.js';
import { APP_CHANGED_TOPIC, MACROS_TOPIC } from '../integrations/apps/apps-service.js';
import { PROPRESENTER_TOPIC } from '../integrations/propresenter/manager.js';
import { TIMECODE_TOPIC } from '../timecode/timecode-service.js';
import { createContext } from '../services.js';

/** About 1 Hz engine counters (polled from the engine facade). */
export const ENGINE_STATS_TOPIC = 'engine.stats';
/** Engine errors and watchdog restarts, pushed as they happen (`engineEventSchema`). */
export const ENGINE_EVENTS_TOPIC = 'engine.events';
/** Per-fixture visual state (`fixtureStateEventSchema`), streamed only while subscribed. */
export const FIXTURE_STATE_TOPIC = 'state:fixtures';
/** The subscriber's own programmer buffer. */
export const PROGRAMMER_TOPIC = 'programmer';
/** Cuelist playback events. */
export const PLAYBACK_TOPIC = 'playback';

export interface WsHubOptions {
  /** Output frame interval. 34 ms keeps streams under 30 Hz. */
  outputIntervalMs?: number;
  /** `engine.stats` interval. Default 1000 ms. */
  statsIntervalMs?: number;
  /** Skip output frames for a client with more than this many bytes unsent. */
  maxOutputBacklogBytes?: number;
  /** Disconnect a client with more than this many bytes unsent (it cannot keep up). */
  maxBacklogBytes?: number;
  /** Liveness ping interval. Default 30 s. */
  heartbeatMs?: number;
  /** Most universes one `output:N-M` subscription may cover. */
  maxOutputUniverses?: number;
  /** `state:fixtures` interval. 34 ms keeps it under 30 Hz. */
  fixtureStateIntervalMs?: number;
  /** A full `state:fixtures` event is sent at least this often (default 5 s). */
  fixtureFullRefreshMs?: number;
}

const OPEN = 1;

interface OutputSubscription {
  topic: string;
  from: number;
  to: number;
}

class WsSession {
  readonly topics = new Set<string>();
  readonly outputs = new Map<string, OutputSubscription>();
  /** Last frame sent per `topic#universe`, so unchanged universes are not resent. */
  readonly lastSent = new Map<string, Uint8Array>();
  /** `state:fixtures` bookkeeping: what this client last received. */
  fixtureKeys: string[] | null = null;
  fixtureVersion = -1;
  fixtureFullAt = 0;
  alive = true;

  constructor(
    readonly socket: WebSocket,
    readonly credentials: Credentials,
    public actor: Actor,
  ) {}
}

/** Control surface status, learn results and the input activity monitor. */
export const SURFACES_TOPIC = 'surfaces';

function topicPermission(topic: string): Permission {
  if (topic === 'audit') return 'users.manage';
  if (topic === 'rdm') return 'rdm.view';
  if (topic === ARTNET_TOPIC) return 'output.configure';
  return 'show.view';
}

/**
 * The WebSocket side of the API (SPEC §9.4): subscriptions, commands, event fan-out, throttled
 * output frames and `engine.stats`.
 */
export class WsHub {
  readonly #deps: RouteDeps;
  readonly #options: Required<WsHubOptions>;
  readonly #sessions = new Set<WsSession>();
  readonly #unsubscribeBus: () => void;
  #outputTimer: NodeJS.Timeout | undefined;
  #statsTimer: NodeJS.Timeout | undefined;
  #fixtureTimer: NodeJS.Timeout | undefined;
  readonly #fixtureSource: FixtureStateSource;
  #heartbeatTimer: NodeJS.Timeout | undefined;

  constructor(deps: RouteDeps, options: WsHubOptions = {}) {
    this.#deps = deps;
    this.#options = {
      outputIntervalMs: 34,
      statsIntervalMs: 1000,
      maxOutputBacklogBytes: 256 * 1024,
      maxBacklogBytes: 4 * 1024 * 1024,
      heartbeatMs: 30_000,
      maxOutputUniverses: 64,
      fixtureStateIntervalMs: 34,
      fixtureFullRefreshMs: 5000,
      ...options,
    };
    this.#fixtureSource = new FixtureStateSource(deps.services.engine, deps.services.program);
    this.#unsubscribeBus = deps.services.bus.subscribe((event) => this.#onBusEvent(event));
  }

  get sessionCount(): number {
    return this.#sessions.size;
  }

  /** Whether any session is subscribed to `topic` (lets producers skip work nobody sees). */
  hasSubscribers(topic: string): boolean {
    for (const session of this.#sessions) if (session.topics.has(topic)) return true;
    return false;
  }

  /** Take over an upgraded socket. */
  attach(socket: WebSocket, credentials: Credentials, actor: Actor): void {
    const session = new WsSession(socket, credentials, actor);
    this.#sessions.add(session);
    this.#ensureHeartbeat();
    socket.on('message', (data, isBinary) => {
      void this.#onMessage(session, data, isBinary).catch((error: unknown) => {
        this.#deps.services.logger.error({ err: error }, 'websocket message handler failed');
      });
    });
    socket.on('pong', () => {
      session.alive = true;
    });
    socket.on('close', () => this.#drop(session));
    socket.on('error', () => this.#drop(session));
  }

  close(): void {
    this.#unsubscribeBus();
    for (const timer of [
      this.#outputTimer,
      this.#statsTimer,
      this.#fixtureTimer,
      this.#heartbeatTimer,
    ]) {
      if (timer) clearInterval(timer);
    }
    this.#outputTimer = this.#statsTimer = this.#fixtureTimer = this.#heartbeatTimer = undefined;
    for (const session of this.#sessions) session.socket.terminate();
    this.#sessions.clear();
  }

  // ---- sending -----------------------------------------------------------------------------

  #send(session: WsSession, message: ServerMessage): boolean {
    const { socket } = session;
    if (socket.readyState !== OPEN) return false;
    if (socket.bufferedAmount > this.#options.maxBacklogBytes) {
      // The client is not reading: drop it rather than buffer without bound.
      socket.close(1013, 'client too slow');
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  }

  #sendError(session: WsSession, error: BeaconError, id?: string): void {
    this.#send(session, { type: 'error', ...(id ? { id } : {}), error: error.toJSON() });
  }

  // ---- incoming ----------------------------------------------------------------------------

  async #onMessage(session: WsSession, data: unknown, isBinary: boolean): Promise<void> {
    if (isBinary) {
      this.#sendError(session, BeaconError.validation('Binary messages are not supported'));
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(String(data)) as unknown;
    } catch {
      this.#sendError(session, BeaconError.validation('Message is not valid JSON'));
      return;
    }
    const parsed = clientMessageSchema.safeParse(raw);
    if (!parsed.success) {
      const id = (raw as { id?: unknown } | null)?.id;
      this.#sendError(
        session,
        BeaconError.validation('Invalid message', issuesFromZod(parsed.error)),
        typeof id === 'string' ? id : undefined,
      );
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case 'subscribe':
        this.#subscribe(session, message.topics, message.id);
        return;
      case 'unsubscribe':
        this.#unsubscribe(session, message.topics, message.id);
        return;
      case 'command':
        await this.#command(session, message.id, message.name, message.input);
        return;
    }
  }

  async #command(session: WsSession, id: string, name: string, input: unknown): Promise<void> {
    const { services, registry } = this.#deps;
    // Resolve credentials again so revoked tokens and changed roles apply to the very next call.
    const actor = this.#resolve(session);
    if (!actor) {
      this.#send(session, {
        type: 'result',
        id,
        ok: false,
        error: BeaconError.unauthorized('Session is no longer valid').toJSON(),
      });
      session.socket.close(4401, 'unauthorized');
      return;
    }
    const outcome = await registry.run(name, input, createContext(services, actor, id));
    if (outcome.ok) {
      this.#send(session, { type: 'result', id, ok: true, output: outcome.output });
    } else {
      this.#send(session, { type: 'result', id, ok: false, error: outcome.error.toJSON() });
    }
  }

  #subscribe(session: WsSession, topics: string[], id: string | undefined): void {
    try {
      for (const topic of topics) {
        const permission = topicPermission(topic);
        if (!hasPermission(session.actor, permission)) {
          throw BeaconError.forbidden(`Missing permission "${permission}" for topic "${topic}"`);
        }
        const parsed = parseTopic(topic);
        if (parsed?.kind === 'output') {
          if (parsed.to - parsed.from + 1 > this.#options.maxOutputUniverses) {
            throw BeaconError.validation(
              `"${topic}" covers too many universes (max ${this.#options.maxOutputUniverses})`,
            );
          }
        }
      }
    } catch (error) {
      this.#sendError(session, toBeaconError(error), id);
      return;
    }
    for (const topic of topics) {
      session.topics.add(topic);
      const parsed = parseTopic(topic);
      if (parsed?.kind === 'output') {
        session.outputs.set(topic, { topic, from: parsed.from, to: parsed.to });
      }
    }
    if (id)
      this.#send(session, {
        type: 'result',
        id,
        ok: true,
        output: { topics: [...session.topics] },
      });
    this.#updateTimers();
    // Send the current frame immediately instead of waiting for a change.
    this.#streamOutputs([session], true);
    if (topics.includes(ENGINE_STATS_TOPIC)) this.#sendStats(session);
    this.#sendInitial(session, topics);
  }

  /** What a client needs right after subscribing, instead of waiting for the next change. */
  #sendInitial(session: WsSession, topics: readonly string[]): void {
    const { services } = this.#deps;
    if (topics.includes(PROGRAMMER_TOPIC)) {
      this.#send(session, {
        type: 'event',
        topic: PROGRAMMER_TOPIC,
        data: services.programmer.view(session.actor),
      });
    }
    if (topics.includes(PLAYBACK_TOPIC)) {
      this.#send(session, {
        type: 'event',
        topic: PLAYBACK_TOPIC,
        data: services.playback.mastersEvent(),
      });
      this.#send(session, {
        type: 'event',
        topic: PLAYBACK_TOPIC,
        data: services.playback.tempoEvent(),
      });
      for (const data of services.playback.snapshotEvents()) {
        this.#send(session, { type: 'event', topic: PLAYBACK_TOPIC, data });
      }
    }
    if (topics.includes(SURFACES_TOPIC)) {
      for (const surface of services.system.surfaces.list()) {
        const status = services.surfaces.statusOf(surface);
        this.#send(session, {
          type: 'event',
          topic: SURFACES_TOPIC,
          data: {
            type: 'status',
            surfaceId: surface.id,
            connected: status.connected,
            ...(status.error !== undefined ? { error: status.error } : {}),
            lastInputAt: status.lastInputAt,
            learning: status.learning,
          },
        });
      }
    }
    if (topics.includes(ARTNET_TOPIC)) {
      this.#send(session, {
        type: 'event',
        topic: ARTNET_TOPIC,
        data: services.artnetDevices.snapshot(),
      });
    }
    if (topics.includes(PROPRESENTER_TOPIC)) {
      for (const data of services.propresenter.statusEvents()) {
        this.#send(session, { type: 'event', topic: PROPRESENTER_TOPIC, data });
      }
    }
    if (topics.includes(TIMECODE_TOPIC)) {
      for (const data of services.timecode.sources()) {
        this.#send(session, { type: 'event', topic: TIMECODE_TOPIC, data });
      }
    }
    if (topics.includes(APP_CHANGED_TOPIC) && session.actor.kind === 'token') {
      const data = { direction: services.apps.directionOf(session.actor) };
      this.#send(session, { type: 'event', topic: APP_CHANGED_TOPIC, data });
    }
    if (topics.includes(FIXTURE_STATE_TOPIC)) {
      // Forget what this client has so the next tick sends a full state.
      session.fixtureKeys = null;
      this.#streamFixtureState([session]);
    }
  }

  #unsubscribe(session: WsSession, topics: string[], id: string | undefined): void {
    for (const topic of topics) {
      session.topics.delete(topic);
      session.outputs.delete(topic);
      for (const key of [...session.lastSent.keys()]) {
        if (key.startsWith(`${topic}#`)) session.lastSent.delete(key);
      }
    }
    if (id)
      this.#send(session, {
        type: 'result',
        id,
        ok: true,
        output: { topics: [...session.topics] },
      });
    this.#updateTimers();
  }

  // ---- auth --------------------------------------------------------------------------------

  /** Re-resolve a session's actor; `null` if its credentials no longer work. */
  #resolve(session: WsSession): Actor | null {
    try {
      const authenticated = this.#deps.services.auth.authenticate(session.credentials);
      if (!authenticated) return null;
      session.actor = authenticated.actor;
      return authenticated.actor;
    } catch {
      return null;
    }
  }

  /** Close sockets whose credentials were revoked, expired or lost the permission to be here. */
  revalidate(): void {
    for (const session of [...this.#sessions]) {
      if (!this.#resolve(session)) {
        session.socket.close(4401, 'unauthorized');
        this.#drop(session);
        continue;
      }
      // Drop topics the actor can no longer read.
      for (const topic of [...session.topics]) {
        if (!hasPermission(session.actor, topicPermission(topic))) {
          session.topics.delete(topic);
          session.outputs.delete(topic);
        }
      }
    }
    this.#updateTimers();
  }

  // ---- events ------------------------------------------------------------------------------

  #onBusEvent(event: BusEvent): void {
    if (event.topic === AUTH_CHANGED_TOPIC) {
      this.revalidate();
      return;
    }
    for (const session of this.#sessions) {
      if (!session.topics.has(event.topic)) continue;
      if (event.requires && !hasPermission(session.actor, event.requires)) continue;
      if (event.audience && !event.audience(session.actor)) continue;
      if (event.topic === 'cue.events' && !this.#deps.services.apps.mayHear(session.actor))
        continue;
      if (
        event.actor &&
        (event.actor.kind !== session.actor.kind || event.actor.id !== session.actor.id)
      ) {
        continue;
      }
      this.#send(session, { type: 'event', topic: event.topic, data: event.data });
    }
  }

  // ---- timers ------------------------------------------------------------------------------

  #updateTimers(): void {
    const wantsOutput = [...this.#sessions].some((s) => s.outputs.size > 0);
    const wantsStats = [...this.#sessions].some((s) => s.topics.has(ENGINE_STATS_TOPIC));
    const wantsFixtures = [...this.#sessions].some((s) => s.topics.has(FIXTURE_STATE_TOPIC));
    // Art-Net devices are only polled for while somebody watches the list.
    this.#deps.services.artnetDevices.setWatching(
      [...this.#sessions].some((s) => s.topics.has(ARTNET_TOPIC)),
    );
    this.#deps.services.apps.setListening(
      new Set(
        [...this.#sessions]
          .filter((s) => s.topics.has(MACROS_TOPIC) && s.actor.kind === 'token')
          .map((s) => s.actor.id),
      ),
    );
    if (wantsFixtures && !this.#fixtureTimer) {
      this.#fixtureTimer = setInterval(
        () => this.#streamFixtureState(this.#sessions),
        this.#options.fixtureStateIntervalMs,
      );
      this.#fixtureTimer.unref();
    } else if (!wantsFixtures && this.#fixtureTimer) {
      clearInterval(this.#fixtureTimer);
      this.#fixtureTimer = undefined;
    }
    if (wantsOutput && !this.#outputTimer) {
      this.#outputTimer = setInterval(
        () => this.#streamOutputs(this.#sessions, false),
        this.#options.outputIntervalMs,
      );
      this.#outputTimer.unref();
    } else if (!wantsOutput && this.#outputTimer) {
      clearInterval(this.#outputTimer);
      this.#outputTimer = undefined;
    }
    if (wantsStats && !this.#statsTimer) {
      this.#statsTimer = setInterval(() => {
        for (const session of this.#sessions) {
          if (session.topics.has(ENGINE_STATS_TOPIC)) this.#sendStats(session);
        }
      }, this.#options.statsIntervalMs);
      this.#statsTimer.unref();
    } else if (!wantsStats && this.#statsTimer) {
      clearInterval(this.#statsTimer);
      this.#statsTimer = undefined;
    }
  }

  #ensureHeartbeat(): void {
    if (this.#heartbeatTimer) return;
    this.#heartbeatTimer = setInterval(() => {
      for (const session of [...this.#sessions]) {
        if (!session.alive) {
          session.socket.terminate();
          this.#drop(session);
          continue;
        }
        session.alive = false;
        session.socket.ping();
      }
      this.revalidate();
    }, this.#options.heartbeatMs);
    this.#heartbeatTimer.unref();
  }

  #sendStats(session: WsSession): void {
    const { services } = this.#deps;
    this.#send(session, {
      type: 'event',
      topic: ENGINE_STATS_TOPIC,
      data: {
        at: new Date(services.now()).toISOString(),
        ...services.engine.stats(),
        ...flattenArtnetNodes(services.artnetDevices.nodeStats()),
      },
    });
  }

  /**
   * Push changed universes to output subscribers. A client whose socket has a large unsent
   * backlog skips the frame (and is not marked as having received it), so slow clients see
   * fewer, newer frames instead of an ever-growing queue.
   */
  #streamOutputs(sessions: Iterable<WsSession>, force: boolean): void {
    const frames = new Map<number, Uint8Array>();
    for (const session of sessions) {
      if (session.outputs.size === 0 || session.socket.readyState !== OPEN) continue;
      for (const { topic, from, to } of session.outputs.values()) {
        for (let universe = from; universe <= to; universe++) {
          if (session.socket.bufferedAmount > this.#options.maxOutputBacklogBytes) break;
          let frame = frames.get(universe);
          if (!frame) {
            frame = this.#deps.services.engine.getUniverse(universe);
            frames.set(universe, frame);
          }
          const key = `${topic}#${universe}`;
          const previous = session.lastSent.get(key);
          if (!force && previous && Buffer.compare(previous, frame) === 0) continue;
          const sent = this.#send(session, {
            type: 'event',
            topic,
            data: { universe, data: Buffer.from(frame).toString('base64') },
          });
          if (sent) session.lastSent.set(key, frame);
        }
      }
    }
  }

  /**
   * `state:fixtures` (SPEC §9.4): one frame is computed per tick and shared by all subscribers.
   * Each client gets a full event first (and when the program changed, and every
   * `fixtureFullRefreshMs`), otherwise only the fixtures that changed since what it last got;
   * nothing is sent when nothing changed.
   */
  #streamFixtureState(sessions: Iterable<WsSession>): void {
    let frame: ReturnType<FixtureStateSource['frame']> | undefined;
    const now = this.#deps.services.now();
    for (const session of sessions) {
      if (!session.topics.has(FIXTURE_STATE_TOPIC) || session.socket.readyState !== OPEN) continue;
      if (session.socket.bufferedAmount > this.#options.maxOutputBacklogBytes) continue;
      if (frame === undefined) frame = this.#fixtureSource.frame();
      if (!frame) continue;
      const full =
        session.fixtureKeys === null ||
        session.fixtureVersion !== frame.programVersion ||
        session.fixtureKeys.length !== frame.keys.length ||
        now - session.fixtureFullAt >= this.#options.fixtureFullRefreshMs;
      let fixtures = frame.visuals;
      if (!full) {
        const previous = session.fixtureKeys as string[];
        const { keys } = frame;
        fixtures = frame.visuals.filter((_, i) => previous[i] !== keys[i]);
        if (fixtures.length === 0) continue;
      }
      const sent = this.#send(session, {
        type: 'event',
        topic: FIXTURE_STATE_TOPIC,
        data: { programVersion: frame.programVersion, full, fixtures },
      });
      if (!sent) continue;
      session.fixtureKeys = frame.keys;
      session.fixtureVersion = frame.programVersion;
      if (full) session.fixtureFullAt = now;
    }
  }

  #drop(session: WsSession): void {
    this.#sessions.delete(session);
    session.topics.clear();
    session.outputs.clear();
    session.lastSent.clear();
    session.fixtureKeys = null;
    this.#updateTimers();
    if (this.#sessions.size === 0 && this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = undefined;
    }
  }
}
