import {
  LimitSet,
  buildLimitRig,
  complianceAcceptedSchema,
  limitRuleSchema,
  masterLimitSchema,
} from '@beacon/core';
import type {
  Actor,
  ComplianceAccepted,
  LimitRig,
  LimitRule,
  Limits,
  MasterLimit,
  ShowChangeEvent,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { ProgramReader } from '../catalog/program.js';
import { RigReader } from '../catalog/rig.js';
import type { Catalog } from '../catalog/catalog.js';
import type { EventBus } from '../events/bus.js';
import type { SettingsStore } from '../system/settings-store.js';

/** Changes after which the limits, or the fixtures they cover, may be different. */
const RELEVANT = new Set([
  'limitRule',
  'masterLimit',
  'fixture',
  'profile',
  'group',
  'venue',
  'show',
]);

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

/** What an admin accepted in a show (docs/design/limits.md §7). */
export const readAccepted = (showDb: Db): ComplianceAccepted[] =>
  (showDb.prepare('SELECT data FROM compliance_accepted').all() as { data: string }[]).map((row) =>
    complianceAcceptedSchema.parse(JSON.parse(row.data)),
  );

const NO_LIMITS: Limits = { rules: [], masters: [] };
const NOTHING = () => undefined;
const NO_SET = new LimitSet({ rules: [], fixtures: [], groups: [] });
const NO_RIG = buildLimitRig(NOTHING, NOTHING);

/** The limits of the open show's venue, ready to check values against. */
export class LimitsService {
  readonly #options: {
    catalog: Catalog;
    settings: SettingsStore;
    bus: EventBus;
  };
  #cached: { limits: Limits; set: LimitSet; rig: LimitRig } | null = null;
  #unsubscribe: (() => void) | null = null;

  constructor(options: { catalog: Catalog; settings: SettingsStore; bus: EventBus }) {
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

  #load(): { limits: Limits; set: LimitSet; rig: LimitRig } {
    if (this.#cached) return this.#cached;
    const { catalog, settings } = this.#options;
    const showId = settings.currentShowId;
    const show = showId ? catalog.shows.get(showId) : undefined;
    if (!show || !catalog.venues.exists(show.venueId)) {
      return { limits: NO_LIMITS, set: NO_SET, rig: NO_RIG };
    }
    const venueDb = catalog.venues.handle(show.venueId);
    const limits = readLimits(venueDb);
    const reader = new RigReader(venueDb);
    // From the venue itself: a fixture that was just patched is not in the compiled show yet.
    const rig = buildLimitRig(
      (id) => reader.fixture(id),
      (id) => reader.profile(id),
    );
    this.#cached = { limits, set: limitSetOf(venueDb, limits.rules), rig };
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

  /** How values of the open show's fixtures read. */
  get rig(): LimitRig {
    return this.#load().rig;
  }
}

/** A set for `rules` on the rig in a venue file (nothing is read when there are no rules). */
export function limitSetOf(venueDb: Db, rules: readonly LimitRule[]): LimitSet {
  if (!rules.some((rule) => rule.enabled)) {
    return NO_SET;
  }
  return new LimitSet({
    rules,
    fixtures: new RigReader(venueDb).fixtures(),
    groups: new ProgramReader(venueDb, venueDb).groups(),
  });
}
