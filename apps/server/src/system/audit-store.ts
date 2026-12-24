import { LIMIT_AUDIT_COMMAND, newId } from '@beacon/core';
import type {
  ActorSummary,
  AuditEntry,
  AuditId,
  AuditLimitFilter,
  LimitHit,
  ErrorCode,
  JsonValue,
  ShowId,
} from '@beacon/core';
import type { Database as Db, Statement } from 'better-sqlite3';

const MAX_INPUT_BYTES = 8 * 1024;
/** Field names (any case/camelCase) whose values are secrets: pin, password, token, ... */
const SECRET_KEY = /pin$|pass(word|wd|phrase)|secret|token$|authorization|cookie|credential/i;

/**
 * Copy `value` as plain JSON with secret-looking fields masked (SPEC §14: PINs, passwords and
 * token secrets must never reach the log). Matches on key names, at any depth. Anything that is
 * not JSON-serialisable becomes `null`; oversized inputs are replaced by a marker.
 */
export function redactInput(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  const walk = (v: unknown, depth: number): JsonValue => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (depth > 12) return '[too deep]';
    if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));
    if (typeof v === 'object') {
      const out: Record<string, JsonValue> = {};
      for (const [key, item] of Object.entries(v)) {
        out[key] = SECRET_KEY.test(key) ? '[redacted]' : walk(item, depth + 1);
      }
      return out;
    }
    return null;
  };
  const redacted = walk(value, 0);
  if (JSON.stringify(redacted).length > MAX_INPUT_BYTES) return { truncated: true };
  return redacted;
}

export interface NewAuditEntry {
  at: string;
  actor: ActorSummary;
  command: string;
  showId: ShowId | null;
  input?: unknown;
  ok: boolean;
  errorCode?: ErrorCode | undefined;
  undoable?: boolean;
  durationMs?: number | undefined;
}

export interface AuditQuery {
  /** Only entries at or after this ISO timestamp. */
  since?: string | undefined;
  /** Only entries before this ISO timestamp. */
  until?: string | undefined;
  /** Only entries older than this audit id (paging cursor: ids are time-ordered). */
  before?: string | undefined;
  /** Actor id or display name (case-insensitive). */
  actor?: string | undefined;
  command?: string | undefined;
  /** Entries of a command category: these command names, or names starting with `prefix`. */
  category?: { commands: readonly string[]; prefix: string } | undefined;
  via?: ActorSummary['via'] | undefined;
  /** `true`: only successful calls; `false`: only failed or rejected ones. */
  ok?: boolean | undefined;
  /** Only what limits did, and of that only this. */
  limits?: AuditLimitFilter | undefined;
  showId?: ShowId | undefined;
  limit?: number | undefined;
}

const LIMIT_OUTCOMES_OF: Record<Exclude<AuditLimitFilter, 'any'>, LimitHit['outcome'][]> = {
  held: ['clamped', 'kept', 'refused'],
  reported: ['reported'],
  override: ['override'],
};

interface AuditRow {
  id: string;
  at: string;
  actor_kind: ActorSummary['kind'];
  actor_id: string;
  actor_name: string;
  via: ActorSummary['via'];
  command: string;
  show_id: string | null;
  input: string | null;
  ok: number;
  error_code: ErrorCode | null;
  undoable: number;
  duration_ms: number | null;
}

export const AUDIT_DEFAULT_LIMIT = 100;
export const AUDIT_MAX_LIMIT = 1000;

/** Entries older than this are deleted. */
export const AUDIT_KEEP_DAYS = 365;
/** At most this many entries are kept (roughly 200 MB); the oldest go first. */
export const AUDIT_MAX_ENTRIES = 500_000;
/** How long an entry may wait in memory before it is written. */
const FLUSH_MS = 250;
/** Write at once when this many entries are waiting. */
const FLUSH_ENTRIES = 200;
/** If the database cannot be written, at most this many entries wait for a retry. */
const MAX_WAITING = 10_000;
const PRUNE_EVERY_MS = 60 * 60_000;
/** Deleted per step, so pruning a big log never blocks the server for long. */
const PRUNE_BATCH = 2000;
const DAY_MS = 24 * 60 * 60_000;

export interface AuditRetention {
  keepDays: number;
  maxEntries: number;
}

/**
 * The audit log. Every command is logged, every step of a moving fader included, so entries are
 * collected and written together ({@link flush}: a quarter of a second later at most, before any
 * read, and on close) instead of one transaction each. A crash can lose that last moment.
 */
export class AuditStore {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #retention: AuditRetention;
  #insert: Statement | undefined;
  #waiting: AuditRow[] = [];
  #flushTimer: NodeJS.Timeout | undefined;
  #pruneTimer: NodeJS.Timeout | undefined;
  #onError: (error: unknown) => void = () => undefined;

  constructor(db: Db, now: () => number = Date.now, retention: Partial<AuditRetention> = {}) {
    this.#db = db;
    this.#now = now;
    this.#retention = { keepDays: AUDIT_KEEP_DAYS, maxEntries: AUDIT_MAX_ENTRIES, ...retention };
  }

  /** Delete old entries now and every hour. `onError` hears about background write failures. */
  start(onError: (error: unknown) => void): void {
    this.#onError = onError;
    this.#schedulePrune(0);
  }

  /** Write what is waiting and stop the timers. Call before closing the database. */
  close(): void {
    if (this.#pruneTimer) clearTimeout(this.#pruneTimer);
    this.#pruneTimer = undefined;
    this.#tryFlush();
    if (this.#flushTimer) clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
  }

  /** Append an entry. The input is redacted here, so callers cannot forget to. */
  record(entry: NewAuditEntry): AuditEntry {
    const input = redactInput(entry.input);
    const row: AuditRow = {
      id: newId<AuditId>(),
      at: entry.at,
      actor_kind: entry.actor.kind,
      actor_id: entry.actor.id,
      actor_name: entry.actor.displayName,
      via: entry.actor.via,
      command: entry.command,
      show_id: entry.showId,
      input: input === undefined ? null : JSON.stringify(input),
      ok: entry.ok ? 1 : 0,
      error_code: entry.errorCode ?? null,
      undoable: entry.undoable ? 1 : 0,
      duration_ms: entry.durationMs ?? null,
    };
    this.#waiting.push(row);
    if (this.#waiting.length >= FLUSH_ENTRIES && !this.#db.inTransaction) this.#tryFlush();
    this.#scheduleFlush();
    return toEntry(row);
  }

  /** Write the waiting entries in one transaction. On failure they stay waiting. */
  flush(): void {
    const rows = this.#waiting;
    if (rows.length === 0) return;
    const insert = (this.#insert ??= this.#db.prepare(
      `INSERT INTO audit_log (id, at, actor_kind, actor_id, actor_name, via, command, show_id,
         input, ok, error_code, undoable, duration_ms)
       VALUES (@id, @at, @actor_kind, @actor_id, @actor_name, @via, @command, @show_id,
         @input, @ok, @error_code, @undoable, @duration_ms)`,
    ));
    this.#db.transaction(() => {
      for (const row of rows) insert.run(row);
    })();
    this.#waiting = [];
  }

  #tryFlush(): void {
    if (!this.#db.open) {
      this.#waiting = []; // logged after the server closed its database
      return;
    }
    try {
      this.flush();
    } catch (error) {
      if (this.#waiting.length > MAX_WAITING) this.#waiting = this.#waiting.slice(-MAX_WAITING);
      this.#onError(error);
    }
  }

  #scheduleFlush(): void {
    if (this.#flushTimer || this.#waiting.length === 0) return;
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      this.#tryFlush();
      this.#scheduleFlush(); // only if the write failed
    }, FLUSH_MS);
    this.#flushTimer.unref();
  }

  #schedulePrune(delayMs: number): void {
    this.#pruneTimer = setTimeout(() => {
      let more = false;
      try {
        more = this.prune() > 0;
      } catch (error) {
        this.#onError(error);
      }
      this.#schedulePrune(more ? 50 : PRUNE_EVERY_MS);
    }, delayMs);
    this.#pruneTimer.unref();
  }

  /** Delete one batch of entries that are too old or too many; returns how many went. */
  prune(): number {
    const { keepDays, maxEntries } = this.#retention;
    const cutoff = new Date(this.#now() - keepDays * DAY_MS).toISOString();
    const old = this.#db
      .prepare(
        `DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE at < ? ORDER BY at LIMIT ?)`,
      )
      .run(cutoff, PRUNE_BATCH).changes;
    if (old > 0) return old;
    const { n } = this.#db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number };
    if (n <= maxEntries) return 0;
    return this.#db
      .prepare('DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log ORDER BY id LIMIT ?)')
      .run(Math.min(PRUNE_BATCH, n - maxEntries)).changes;
  }

  /** Newest first. */
  query(query: AuditQuery = {}): AuditEntry[] {
    this.flush();
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.since) {
      where.push('at >= ?');
      params.push(query.since);
    }
    if (query.actor) {
      where.push('(actor_id = ? OR actor_name = ? COLLATE NOCASE)');
      params.push(query.actor, query.actor);
    }
    if (query.until) {
      where.push('at < ?');
      params.push(query.until);
    }
    if (query.before) {
      where.push('id < ?');
      params.push(query.before);
    }
    if (query.command) {
      where.push('command = ?');
      params.push(query.command);
    }
    if (query.category) {
      const { commands, prefix } = query.category;
      const marks = commands.map(() => '?').join(', ');
      where.push(
        `(${commands.length > 0 ? `command IN (${marks}) OR ` : ''}substr(command, 1, ?) = ?)`,
      );
      params.push(...commands, prefix.length, prefix);
    }
    if (query.via) {
      where.push('via = ?');
      params.push(query.via);
    }
    if (query.ok !== undefined) {
      where.push('ok = ?');
      params.push(query.ok ? 1 : 0);
    }
    if (query.showId) {
      where.push('show_id = ?');
      params.push(query.showId);
    }
    if (query.limits) {
      where.push('command = ?');
      params.push(LIMIT_AUDIT_COMMAND);
      if (query.limits !== 'any') {
        // Quotes inside a name are escaped in JSON, so a name can never look like this.
        const outcomes = LIMIT_OUTCOMES_OF[query.limits];
        where.push(`(${outcomes.map(() => 'input LIKE ?').join(' OR ')})`);
        params.push(...outcomes.map((outcome) => `%"outcome":"${outcome}"%`));
      }
    }
    const limit = Math.min(Math.max(query.limit ?? AUDIT_DEFAULT_LIMIT, 1), AUDIT_MAX_LIMIT);
    const sql = `SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY id DESC LIMIT ?`;
    return (this.#db.prepare(sql).all(...params, limit) as AuditRow[]).map(toEntry);
  }
}

function toEntry(row: AuditRow): AuditEntry {
  const entry: AuditEntry = {
    id: row.id as AuditId,
    at: row.at,
    actor: { kind: row.actor_kind, id: row.actor_id, displayName: row.actor_name, via: row.via },
    command: row.command,
    showId: row.show_id as ShowId | null,
    ok: row.ok === 1,
    undoable: row.undoable === 1,
  };
  if (row.input !== null) entry.input = JSON.parse(row.input) as JsonValue;
  if (row.error_code) entry.errorCode = row.error_code;
  if (row.duration_ms !== null) entry.durationMs = row.duration_ms;
  return entry;
}
