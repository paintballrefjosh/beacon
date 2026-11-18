import { newId } from '@beacon/core';
import type { ActorSummary, AuditEntry, AuditId, ErrorCode, JsonValue, ShowId } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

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
  limit?: number | undefined;
}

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

export class AuditStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  /** Append an entry. The input is redacted here, so callers cannot forget to. */
  record(entry: NewAuditEntry): AuditEntry {
    const id = newId<AuditId>();
    const input = redactInput(entry.input);
    this.#db
      .prepare(
        `INSERT INTO audit_log (id, at, actor_kind, actor_id, actor_name, via, command, show_id,
           input, ok, error_code, undoable, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.at,
        entry.actor.kind,
        entry.actor.id,
        entry.actor.displayName,
        entry.actor.via,
        entry.command,
        entry.showId,
        input === undefined ? null : JSON.stringify(input),
        entry.ok ? 1 : 0,
        entry.errorCode ?? null,
        entry.undoable ? 1 : 0,
        entry.durationMs ?? null,
      );
    const row = this.#db.prepare('SELECT * FROM audit_log WHERE id = ?').get(id) as AuditRow;
    return toEntry(row);
  }

  /** Newest first. */
  query(query: AuditQuery = {}): AuditEntry[] {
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
