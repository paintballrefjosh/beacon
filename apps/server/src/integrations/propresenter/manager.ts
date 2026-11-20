import { BeaconError } from '@beacon/core';
import type {
  Actor,
  CommandOutcome,
  Permission,
  ProPresenterConnection,
  ProPresenterConnectionView,
  ProPresenterEventPayload,
  ProPresenterPresentationView,
  ProPresenterStatus,
  ProPresenterTrigger,
} from '@beacon/core';
import { resolveCuelistArgs } from '@beacon/surfaces';
import type { Catalog } from '../../catalog/catalog.js';
import { AUTH_CHANGED_TOPIC } from '../../events/bus.js';
import type { BusEvent, EventBus } from '../../events/bus.js';
import type { ProgramService } from '../../playback/program-service.js';
import { SURFACE_PERMISSIONS } from '../../surfaces/surface-manager.js';
import type { SystemDb } from '../../system/system-db.js';
import { DEFAULT_LINK_TIMING, ProPresenterLink } from './link.js';
import type { LinkStatus, LinkTiming } from './link.js';
import type { Observation, PresentationInfo, PresentationRef } from './protocol.js';
import { matchingTriggers } from './rules.js';
import type { RuleContext } from './rules.js';
import { ConnectionStore, listTriggers } from './store.js';

/** The WebSocket topic of ProPresenter status, slide changes and fired triggers. */
export const PROPRESENTER_TOPIC = 'propresenter';

export interface ProPresenterManagerOptions {
  system: SystemDb;
  catalog: Catalog;
  bus: EventBus;
  program: ProgramService;
  /** The effective permissions of a role (auth service). */
  permissionsForRole: (role: 'operator') => Permission[];
  /** Run a command through the normal pipeline (permissions, Show Lock, audit, rate limit). */
  run: (actor: Actor, name: string, input: unknown) => Promise<CommandOutcome>;
  now: () => number;
  logger: {
    debug(obj: object, msg?: string): void;
    warn(obj: object, msg?: string): void;
    error(obj: object, msg?: string): void;
  };
  timing?: Partial<LinkTiming>;
}

interface Runtime {
  connection: ProPresenterConnection;
  signature: string;
  link: ProPresenterLink;
  actor: Actor;
  status: Pick<ProPresenterStatus, 'state' | 'mode' | 'error' | 'version'>;
  presentation: PresentationRef | null;
  slideIndex: number | null;
  lastEventAt: number | null;
  /** Slides of the current presentation (a cache; refetched when it changes). */
  info: PresentationInfo | undefined;
  /** Events of one connection are handled strictly in order. */
  queue: Promise<void>;
  closed: boolean;
}

const signatureOf = (c: ProPresenterConnection): string =>
  JSON.stringify([c.host, c.port, c.enabled, c.pollFallback]);

/**
 * The ProPresenter runtime (SPEC §12.2): one {@link ProPresenterLink} per enabled connection
 * follows the active presentation and slide; every change is matched against the open show's
 * trigger rules and the resulting commands run through the normal command pipeline as a
 * `surface` actor (the connection), so permissions, Show Lock and audit behave exactly like a
 * control surface: live playback commands work, edits are refused.
 *
 * Connections are reloaded from the system database whenever a `propresenter` change event is
 * published (commands and undo alike). Triggers are read from the open show's database for every
 * event, so show switches, edits and undo apply immediately.
 */
export class ProPresenterManager {
  readonly #o: ProPresenterManagerOptions;
  readonly #timing: LinkTiming;
  readonly #runtimes = new Map<string, Runtime>();
  readonly connections: ConnectionStore;
  #unsubscribe: (() => void) | undefined;
  #permissions: Permission[] = [];
  #started = false;

  constructor(options: ProPresenterManagerOptions) {
    this.#o = options;
    this.#timing = { ...DEFAULT_LINK_TIMING, ...options.timing };
    this.connections = new ConnectionStore(options.system.db);
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#refreshPermissions();
    this.#unsubscribe = this.#o.bus.subscribe((event) => this.#onBusEvent(event));
    this.reload();
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    const runtimes = [...this.#runtimes.values()];
    this.#runtimes.clear();
    await Promise.all(runtimes.map((rt) => this.#close(rt)));
  }

  // ---- read side ---------------------------------------------------------------------------

  statusOf(connection: ProPresenterConnection): ProPresenterStatus {
    const rt = this.#runtimes.get(connection.id);
    if (!rt) {
      return { state: connection.enabled ? 'connecting' : 'disabled', lastEventAt: null };
    }
    return {
      state: rt.status.state,
      ...(rt.status.mode ? { mode: rt.status.mode } : {}),
      ...(rt.status.error !== undefined ? { error: rt.status.error } : {}),
      ...(rt.status.version !== undefined ? { version: rt.status.version } : {}),
      ...(rt.presentation ? { presentation: rt.presentation } : {}),
      ...(rt.slideIndex !== null ? { slideIndex: rt.slideIndex } : {}),
      lastEventAt: rt.lastEventAt === null ? null : new Date(rt.lastEventAt).toISOString(),
    };
  }

  views(): ProPresenterConnectionView[] {
    return this.connections.list().map((c) => ({ ...c, status: this.statusOf(c) }));
  }

  /** One `status` event per connection (sent to a client that just subscribed). */
  statusEvents(): ProPresenterEventPayload[] {
    return this.connections
      .list()
      .map((c) => ({ type: 'status', connectionId: c.id, ...this.statusOf(c) }));
  }

  /** The open show's triggers, in evaluation order (none when no show is open). */
  triggers(): ProPresenterTrigger[] {
    const showId = this.#o.system.settings.currentShowId;
    if (!showId) return [];
    try {
      return listTriggers(this.#o.catalog.shows.handle(showId));
    } catch (error) {
      this.#o.logger.error({ err: error }, 'cannot read ProPresenter triggers');
      return [];
    }
  }

  /** The current presentation of a connection with its slides, for building rules by picking. */
  async presentationOf(connectionId: string): Promise<ProPresenterPresentationView> {
    const connection = this.connections.require(connectionId);
    const rt = this.#runtimes.get(connection.id);
    if (!rt) throw BeaconError.conflict(`"${connection.name}" is disabled`);
    if (rt.status.state !== 'connected') {
      throw BeaconError.conflict(
        `"${connection.name}" is not connected${rt.status.error ? `: ${rt.status.error}` : ''}`,
      );
    }
    const presentation = rt.presentation;
    if (!presentation) throw BeaconError.conflict('ProPresenter has no active presentation');
    let info = rt.info?.presentation.uuid === presentation.uuid ? rt.info : undefined;
    if (!info) {
      try {
        info = await rt.link.fetchPresentation(presentation);
      } catch (error) {
        throw BeaconError.conflict(
          `Could not read the presentation from ProPresenter: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (rt.presentation?.uuid === presentation.uuid) rt.info = info;
    }
    return {
      presentation: { uuid: presentation.uuid, name: presentation.name || info.presentation.name },
      slideIndex: rt.slideIndex,
      slides: info.slides,
    };
  }

  // ---- reload ------------------------------------------------------------------------------

  #onBusEvent(event: BusEvent): void {
    if (event.topic === AUTH_CHANGED_TOPIC) {
      this.#refreshPermissions();
      return;
    }
    if (event.topic !== 'show.changes') return;
    if ((event.data as { entity?: string }).entity === 'propresenter') this.reload();
  }

  #refreshPermissions(): void {
    const operator = new Set(this.#o.permissionsForRole('operator'));
    this.#permissions = SURFACE_PERMISSIONS.filter((p) => operator.has(p));
    for (const rt of this.#runtimes.values()) rt.actor = this.#actorFor(rt.connection);
  }

  #actorFor(connection: ProPresenterConnection): Actor {
    return {
      kind: 'surface',
      id: connection.id,
      displayName: `ProPresenter: ${connection.name}`,
      role: 'operator',
      permissions: this.#permissions,
      via: 'surface',
    };
  }

  /** Bring the running links in line with the database. */
  reload(): void {
    if (!this.#started) return;
    try {
      const connections = this.connections.list();
      const live = new Set<string>(connections.map((c) => c.id));
      for (const [id, rt] of [...this.#runtimes]) {
        if (!live.has(id)) {
          this.#runtimes.delete(id);
          void this.#close(rt);
        }
      }
      for (const connection of connections) {
        const signature = signatureOf(connection);
        let rt = this.#runtimes.get(connection.id);
        if (rt && (rt.signature !== signature || !connection.enabled)) {
          this.#runtimes.delete(connection.id);
          void this.#close(rt);
          rt = undefined;
        }
        if (!connection.enabled) {
          this.#publishStatus(connection);
          continue;
        }
        if (rt) {
          rt.connection = connection;
          rt.actor = this.#actorFor(connection);
          continue;
        }
        rt = this.#createRuntime(connection, signature);
        this.#runtimes.set(connection.id, rt);
        rt.link.start();
      }
    } catch (error) {
      this.#o.logger.error({ err: error }, 'failed to reload ProPresenter connections');
    }
  }

  async #close(rt: Runtime): Promise<void> {
    rt.closed = true;
    try {
      await rt.link.stop();
    } catch (error) {
      this.#o.logger.error({ err: error }, 'ProPresenter link did not stop cleanly');
    }
    await rt.queue;
  }

  #createRuntime(connection: ProPresenterConnection, signature: string): Runtime {
    const rt: Runtime = {
      connection,
      signature,
      actor: this.#actorFor(connection),
      status: { state: 'connecting' },
      presentation: null,
      slideIndex: null,
      lastEventAt: null,
      info: undefined,
      queue: Promise.resolve(),
      closed: false,
      link: undefined as unknown as ProPresenterLink,
    };
    rt.link = new ProPresenterLink({
      host: connection.host,
      port: connection.port,
      pollFallback: connection.pollFallback,
      timing: this.#timing,
      logger: this.#o.logger,
      handlers: {
        onStatus: (status) => this.#onLinkStatus(rt, status),
        onBaseline: (observation) => this.#enqueue(rt, () => this.#baseline(rt, observation)),
        onObservation: (observation) => this.#enqueue(rt, () => this.#apply(rt, observation)),
      },
    });
    return rt;
  }

  // ---- state -------------------------------------------------------------------------------

  #enqueue(rt: Runtime, task: () => Promise<void>): void {
    rt.queue = rt.queue
      .then(() => (rt.closed ? undefined : task()))
      .catch((error: unknown) => {
        this.#o.logger.error({ err: error }, 'ProPresenter event handling failed');
      });
  }

  #onLinkStatus(rt: Runtime, status: LinkStatus): void {
    if (rt.closed) return;
    const next: Runtime['status'] = {
      state: status.state,
      ...(status.state === 'error' && status.error !== undefined ? { error: status.error } : {}),
      ...(status.version !== undefined
        ? { version: status.version }
        : rt.status.version !== undefined
          ? { version: rt.status.version }
          : {}),
      ...(status.state === 'connected' && (status.mode ?? rt.status.mode)
        ? { mode: status.mode ?? rt.status.mode }
        : {}),
    };
    // A new session starts without the old mode (it may differ).
    if (status.state === 'connecting') delete next.mode;
    if (JSON.stringify(next) === JSON.stringify(rt.status)) return;
    rt.status = next;
    this.#publishStatus(rt.connection);
  }

  #publish(data: ProPresenterEventPayload): void {
    this.#o.bus.publish({ topic: PROPRESENTER_TOPIC, data });
  }

  #publishStatus(connection: ProPresenterConnection): void {
    this.#publish({
      type: 'status',
      connectionId: connection.id,
      ...this.statusOf(connection),
    });
  }

  /** The state found on (re)connecting: remembered silently unless `fireOnConnect` is set. */
  async #baseline(
    rt: Runtime,
    observation: Extract<Observation, { kind: 'slide' }>,
  ): Promise<void> {
    rt.info = undefined;
    if (rt.connection.fireOnConnect) {
      rt.presentation = null;
      rt.slideIndex = null;
      await this.#apply(rt, observation);
      return;
    }
    rt.presentation = observation.presentation;
    rt.slideIndex = observation.presentation ? observation.index : null;
    this.#publishStatus(rt.connection);
  }

  async #apply(rt: Runtime, observation: Observation): Promise<void> {
    const previous = rt.presentation;
    const previousIndex = rt.slideIndex;
    const incoming = observation.presentation;

    if (!incoming) {
      if (previous) {
        rt.presentation = null;
        rt.slideIndex = null;
        rt.info = undefined;
        this.#publishStatus(rt.connection);
      }
      return;
    }

    const presentationChanged = previous?.uuid !== incoming.uuid;
    if (presentationChanged) {
      rt.presentation = incoming;
      rt.slideIndex = null;
      rt.info = undefined;
      rt.lastEventAt = this.#o.now();
      this.#publishStatus(rt.connection);
      await this.#fire(rt, { event: 'presentation', presentation: incoming, slideIndex: null });
      if (rt.closed) return;
    } else if (previous && incoming.name && previous.name !== incoming.name) {
      rt.presentation = incoming;
    }

    if (observation.kind === 'presentation') {
      // The message does not say which slide is showing: ask.
      if (presentationChanged) {
        try {
          await this.#apply(rt, await rt.link.fetchSlideIndex());
        } catch (error) {
          this.#o.logger.debug({ err: error }, 'ProPresenter slide index resync failed');
        }
      }
      return;
    }

    if (observation.index === null) {
      rt.slideIndex = null;
      return;
    }
    // The same slide again (the stream and a resync both report it): not a change.
    if (!presentationChanged && previousIndex === observation.index) return;
    rt.slideIndex = observation.index;
    rt.lastEventAt = this.#o.now();
    await this.#fire(rt, {
      event: 'slide',
      presentation: rt.presentation ?? incoming,
      slideIndex: observation.index,
    });
  }

  /** Slides of the current presentation, fetching them if the cache is missing or stale. */
  async #slides(rt: Runtime, presentation: PresentationRef, index: number | null) {
    const cached = rt.info;
    if (
      cached?.presentation.uuid === presentation.uuid &&
      (index === null || index < cached.slides.length)
    ) {
      return cached;
    }
    try {
      const info = await rt.link.fetchPresentation(presentation);
      if (rt.presentation?.uuid === presentation.uuid) rt.info = info;
      return info;
    } catch (error) {
      this.#o.logger.debug({ err: error }, 'cannot read the ProPresenter presentation');
      return undefined;
    }
  }

  // ---- triggers ----------------------------------------------------------------------------

  async #fire(
    rt: Runtime,
    what: { event: RuleContext['event']; presentation: PresentationRef; slideIndex: number | null },
  ): Promise<void> {
    const info = await this.#slides(rt, what.presentation, what.slideIndex);
    if (rt.closed) return;
    const slide = what.slideIndex === null ? undefined : info?.slides[what.slideIndex];
    const presentation: PresentationRef = {
      uuid: what.presentation.uuid,
      name: what.presentation.name || info?.presentation.name || '',
    };
    if (what.event === 'slide' && what.slideIndex !== null) {
      this.#publish({
        type: 'slide',
        connectionId: rt.connection.id,
        presentation,
        slideIndex: what.slideIndex,
        ...(slide ? { slide: { label: slide.label, group: slide.group, text: slide.text } } : {}),
      });
    }
    const triggers = this.triggers();
    if (triggers.length === 0) return;
    const ctx: RuleContext = {
      connectionId: rt.connection.id,
      event: what.event,
      presentation,
      slideIndex: what.slideIndex,
      slide,
    };
    for (const trigger of matchingTriggers(triggers, ctx)) {
      await this.#run(rt, trigger, ctx);
      if (rt.closed) return;
    }
  }

  /** Resolve the trigger's action against the open show and run it as the connection. */
  async #run(rt: Runtime, trigger: ProPresenterTrigger, ctx: RuleContext): Promise<void> {
    const compiled = this.#o.program.ensureFresh();
    const lookup = (n: number): string | undefined =>
      compiled?.program.cuelists.find((l) => l.number === n)?.id;
    let command: string;
    let input: Record<string, unknown>;
    if (trigger.action.kind === 'goCueByIndex') {
      const { cuelistNumber, offset = 0 } = trigger.action;
      const cuelistId = lookup(cuelistNumber);
      const cueNumber = (ctx.slideIndex ?? 0) + offset;
      if (cuelistId === undefined || cueNumber < 1) {
        this.#o.logger.debug(
          { trigger: trigger.id, cuelistNumber, cueNumber },
          'ProPresenter trigger dropped: no such cuelist or cue number',
        );
        return;
      }
      command = 'cuelist.jump';
      input = { cuelistId, cueNumber: String(cueNumber) };
    } else {
      const resolution = resolveCuelistArgs(trigger.action.args, lookup);
      if (!resolution.ok) {
        this.#o.logger.debug(
          { trigger: trigger.id, cuelistNumber: resolution.cuelistNumber },
          'ProPresenter trigger dropped: the open show has no such cuelist',
        );
        return;
      }
      command = trigger.action.command;
      input = resolution.args;
    }
    let outcome: CommandOutcome;
    try {
      outcome = await this.#o.run(rt.actor, command, input);
    } catch (error) {
      this.#o.logger.error({ err: error, command }, 'ProPresenter trigger crashed');
      return;
    }
    if (!outcome.ok) {
      this.#o.logger.debug(
        { connection: rt.connection.name, command, error: outcome.error.code },
        'ProPresenter trigger command failed',
      );
    }
    this.#publish({
      type: 'fired',
      connectionId: rt.connection.id,
      triggerId: trigger.id,
      command,
      ok: outcome.ok,
      ...(outcome.ok ? {} : { error: outcome.error.code }),
    });
  }
}
