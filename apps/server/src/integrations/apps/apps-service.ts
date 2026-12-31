import { BeaconError, appDirectionSchema, appMacroSchema } from '@beacon/core';
import type {
  Actor,
  AppDirection,
  AppMacro,
  AppsEvent,
  ConnectedApp,
  CueEvent,
  CueRecord,
  MacroRun,
  MacroUse,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { z } from 'zod';
import type { EventBus } from '../../events/bus.js';
import type { TokenRecord, TokenStore } from '../../system/accounts-store.js';

export const APPS_TOPIC = 'apps';
export const MACROS_TOPIC = 'macros';
export const APP_CHANGED_TOPIC = 'app.changed';

const storedSchema = z.object({
  direction: appDirectionSchema.default('both'),
  macros: z.array(appMacroSchema).default([]),
  seenAt: z.string(),
});
type Stored = z.infer<typeof storedSchema>;

const sends = (direction: AppDirection) => direction === 'both' || direction === 'send';
const receives = (direction: AppDirection) => direction === 'both' || direction === 'receive';
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Programs with an API token that offer macros (SPEC §12.2), and running those macros. */
export class AppsService {
  readonly #db: Db;
  readonly #tokens: TokenStore;
  readonly #bus: EventBus;
  readonly #now: () => number;
  readonly #cue: (cueId: string) => { cue: CueRecord; macrosOnDirect: boolean } | undefined;
  readonly #cueMacros: () => (MacroUse & { app: string })[];
  /** Every app's row, by token id. */
  readonly #apps = new Map<string, Stored>();
  /** Tokens with a connection that listens for macros. */
  #listening: ReadonlySet<string> = new Set();
  #unsubscribe: (() => void) | undefined;

  constructor(options: {
    db: Db;
    tokens: TokenStore;
    bus: EventBus;
    now: () => number;
    /** A cue of the open show, and whether its cuelist runs macros on a direct start. */
    cue: (cueId: string) => { cue: CueRecord; macrosOnDirect: boolean } | undefined;
    /** The macros on the cues of every show. */
    cueMacros: () => (MacroUse & { app: string })[];
  }) {
    this.#db = options.db;
    this.#tokens = options.tokens;
    this.#bus = options.bus;
    this.#now = options.now;
    this.#cue = options.cue;
    this.#cueMacros = options.cueMacros;
    const rows = this.#db.prepare('SELECT token_id, data FROM apps').all() as {
      token_id: string;
      data: string;
    }[];
    for (const row of rows) {
      const parsed = storedSchema.safeParse(JSON.parse(row.data));
      if (parsed.success) this.#apps.set(row.token_id, parsed.data);
    }
  }

  start(): void {
    this.#unsubscribe = this.#bus.subscribe((event) => {
      if (event.topic === 'cue.events') this.#onCue(event.data as CueEvent);
    });
  }

  stop(): void {
    this.#unsubscribe?.();
  }

  // ---- the apps ----------------------------------------------------------------------------

  /** The apps whose token still works, by name. */
  list(): ConnectedApp[] {
    return [...this.#apps]
      .flatMap(([id, app]) => {
        const token = this.#tokens.get(id);
        return token && !token.revokedAt ? [this.#view(token, app)] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  announce(actor: Actor, macros: AppMacro[]): ConnectedApp {
    if (actor.kind !== 'token') {
      throw BeaconError.forbidden('Only a program with an API token can offer macros');
    }
    const unique = [...new Map(macros.map((macro) => [macro.id, macro])).values()];
    return this.#save(actor.id, {
      direction: this.#apps.get(actor.id)?.direction ?? 'both',
      macros: unique,
      seenAt: new Date(this.#now()).toISOString(),
    });
  }

  setDirection(id: string, direction: AppDirection): ConnectedApp {
    const app = this.#apps.get(id);
    if (!app || this.#tokens.get(id)?.revokedAt)
      throw BeaconError.notFound('App not found', { id });
    const saved = this.#save(id, { ...app, direction });
    this.#bus.publish({
      topic: APP_CHANGED_TOPIC,
      data: { direction },
      actor: { kind: 'token', id },
    });
    return saved;
  }

  /** The cues, in every show, that run a macro of the asking app. */
  macrosInUse(actor: Actor): MacroUse[] {
    if (actor.kind !== 'token') {
      throw BeaconError.forbidden('Only a program with an API token has macros');
    }
    const { name } = this.#tokens.require(actor.id);
    return this.#cueMacros()
      .filter((use) => sameName(use.app, name))
      .map(({ id, showId, cuelistId, cueId }) => ({ id, showId, cuelistId, cueId }));
  }

  #save(id: string, app: Stored): ConnectedApp {
    this.#db
      .prepare(
        `INSERT INTO apps (token_id, data) VALUES (?, ?)
         ON CONFLICT (token_id) DO UPDATE SET data = excluded.data`,
      )
      .run(id, JSON.stringify(app));
    this.#apps.set(id, app);
    this.#publish({ type: 'changed' });
    return this.#view(this.#tokens.require(id), app);
  }

  #view(token: TokenRecord, app: Stored): ConnectedApp {
    return { id: token.id, name: token.name, ...app, connected: this.#listening.has(token.id) };
  }

  #publish(data: AppsEvent): void {
    this.#bus.publish({ topic: APPS_TOPIC, data });
  }

  // ---- directions --------------------------------------------------------------------------

  /** Which way Beacon works with this caller; both until somebody chose. */
  directionOf(actor: Actor): AppDirection {
    return (actor.kind === 'token' && this.#apps.get(actor.id)?.direction) || 'both';
  }

  /** Whether Beacon may tell this caller about cues. */
  mayHear(actor: Actor): boolean {
    return sends(this.directionOf(actor));
  }

  /** Whether this caller may run playback commands. */
  mayPlay(actor: Actor): boolean {
    return receives(this.directionOf(actor));
  }

  /** The WebSocket hub: the tokens that listen for macros now. */
  setListening(tokenIds: ReadonlySet<string>): void {
    const before = this.#listening;
    this.#listening = tokenIds;
    const changed =
      before.size !== tokenIds.size || [...tokenIds].some((tokenId) => !before.has(tokenId));
    if (changed) this.#publish({ type: 'changed' });
  }

  // ---- running macros ----------------------------------------------------------------------

  #onCue(event: CueEvent): void {
    if (event.kind !== 'started') return;
    const found = this.#cue(event.cueId);
    if (!found?.cue.macros || (event.direct && !found.macrosOnDirect)) return;
    const { cue } = found;
    const apps = this.list();
    const missed = new Map<string, string[]>();
    for (const macro of cue.macros ?? []) {
      const named = apps.filter((app) => sameName(app.name, macro.app));
      // An app that started the cue is not asked to react to it: the two would go round in circles.
      const wanted = named.filter((app) => sends(app.direction) && app.id !== event.by?.id);
      if (named.length > 0 && wanted.length === 0) continue;
      const here = wanted.filter((app) => app.connected);
      if (here.length === 0) {
        missed.set(macro.app, [...(missed.get(macro.app) ?? []), macro.name]);
        continue;
      }
      const data: MacroRun = {
        id: macro.id,
        name: macro.name,
        cuelistId: cue.cuelistId,
        cueId: cue.id,
        cueNumber: cue.number,
        cueName: cue.name,
        at: event.at,
      };
      for (const app of here) {
        this.#bus.publish({ topic: MACROS_TOPIC, data, actor: { kind: 'token', id: app.id } });
      }
    }
    for (const [app, macros] of missed) {
      this.#publish({ type: 'missed', app, macros, cueNumber: cue.number, cueName: cue.name });
    }
  }
}
