import { LimitSet, limitRuleSchema, masterLimitSchema } from '@beacon/core';
import type { Actor, LevelOf, LimitRule, Limits, MasterLimit, ShowChangeEvent } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { ProgramReader } from '../catalog/program.js';
import { RigReader } from '../catalog/rig.js';
import type { Catalog } from '../catalog/catalog.js';
import type { EventBus } from '../events/bus.js';
import type { ProgramService } from '../playback/program-service.js';
import type { SettingsStore } from '../system/settings-store.js';

/** Changes after which the limits, or the fixtures they cover, may be different. */
const RELEVANT = new Set(['limitRule', 'masterLimit', 'fixture', 'group', 'venue', 'show']);

export function readLimits(venueDb: Db): Limits {
  const docs = (table: string) =>
    (venueDb.prepare(`SELECT data FROM ${table}`).all() as { data: string }[]).map(
      (row) => JSON.parse(row.data) as unknown,
    );
  return {
    rules: docs('limit_rules')
      .map((doc) => limitRuleSchema.parse(doc))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name)),
    masters: docs('master_limits').map((doc) => masterLimitSchema.parse(doc)),
  };
}

const NO_LIMITS: Limits = { rules: [], masters: [] };

/** The limits of the open show's venue, ready to check values against. */
export class LimitsService {
  readonly #options: {
    catalog: Catalog;
    settings: SettingsStore;
    program: ProgramService;
    bus: EventBus;
  };
  #cached: { limits: Limits; set: LimitSet } | null = null;
  #unsubscribe: (() => void) | null = null;

  constructor(options: {
    catalog: Catalog;
    settings: SettingsStore;
    program: ProgramService;
    bus: EventBus;
  }) {
    this.#options = options;
    this.#unsubscribe = options.bus.subscribe((event) => {
      if (event.topic !== 'show.changes') return;
      const change = event.data as ShowChangeEvent;
      if (RELEVANT.has(change.entity)) this.#cached = null;
      else if (change.entity === 'settings' && change.ids.includes('currentShowId')) {
        this.#cached = null;
      }
    });
  }

  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  /** Only the Admin role is not held by the limits, for people and tokens; nor is the server. */
  exempt(actor: Actor): boolean {
    return actor.kind === 'system' || actor.role === 'admin';
  }

  #load(): { limits: Limits; set: LimitSet } {
    if (this.#cached) return this.#cached;
    const { catalog, settings } = this.#options;
    const showId = settings.currentShowId;
    const show = showId ? catalog.shows.get(showId) : undefined;
    if (!show || !catalog.venues.exists(show.venueId)) {
      return { limits: NO_LIMITS, set: new LimitSet({ rules: [], fixtures: [], groups: [] }) };
    }
    const venueDb = catalog.venues.handle(show.venueId);
    const limits = readLimits(venueDb);
    this.#cached = { limits, set: limitSetOf(venueDb, limits.rules) };
    return this.#cached;
  }

  get limits(): Limits {
    return this.#load().limits;
  }

  get set(): LimitSet {
    return this.#load().set;
  }

  master(id: string): MasterLimit | undefined {
    return this.limits.masters.find((limit) => limit.id === id);
  }

  /** The level a capability sets on a fixture (from the last compile). */
  readonly levelOf: LevelOf = (fixtureId, key, value) => {
    const index = this.#options.program.current()?.ctx.index;
    if (!index) return undefined;
    for (const slot of index.slotsForKey(fixtureId, key)) {
      const channel = index.channelOf(slot);
      const cap = channel?.capabilities?.find((c) => c.id === value.id);
      if (!channel || !cap) continue;
      const dmx = cap.dmxFrom + (value.value ?? 0.5) * (cap.dmxTo - cap.dmxFrom);
      return Math.min(1, Math.max(0, dmx / (2 ** channel.resolution - 1)));
    }
    return undefined;
  };
}

/** A set for `rules` on the rig in a venue file (nothing is read when there are no rules). */
export function limitSetOf(venueDb: Db, rules: readonly LimitRule[]): LimitSet {
  if (!rules.some((rule) => rule.enabled)) {
    return new LimitSet({ rules: [], fixtures: [], groups: [] });
  }
  return new LimitSet({
    rules,
    fixtures: new RigReader(venueDb).fixtures(),
    groups: new ProgramReader(venueDb, venueDb).groups(),
  });
}
