import { BeaconError, CURRENT_LAYOUT_NAME, jsonValueSchema, newId } from '@beacon/core';
import type { JsonValue, Layout, LayoutId, Role, UserId } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { isUniqueViolation, nowIso } from './util.js';

interface LayoutRow {
  id: string;
  name: string;
  scope: 'user' | 'role' | 'shared';
  owner_id: string | null;
  role: Role | null;
  current: number;
  computer_id: string | null;
  payload: string;
  created_at: string;
  updated_at: string;
}

function toLayout(row: LayoutRow): Layout {
  const layout: Layout = {
    id: row.id as LayoutId,
    name: row.name,
    scope: row.scope,
    ownerId: row.owner_id as UserId | null,
    current: row.current === 1,
    computerId: row.computer_id,
    payload: jsonValueSchema.parse(JSON.parse(row.payload)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.role) layout.role = row.role;
  return layout;
}

/** Layouts (SPEC §10.1): per-user named layouts, a working layout, and role defaults. */
export class LayoutStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number) {
    this.#db = db;
    this.#now = now;
  }

  get(id: string): Layout | undefined {
    const row = this.#db.prepare('SELECT * FROM layouts WHERE id = ?').get(id) as
      LayoutRow | undefined;
    return row ? toLayout(row) : undefined;
  }

  require(id: string): Layout {
    const layout = this.get(id);
    if (!layout) throw BeaconError.notFound('Layout not found', { id });
    return layout;
  }

  /** A user's own layouts: the working layout first, then named ones by name. */
  listForUser(userId: string): Layout[] {
    return (
      this.#db
        .prepare(
          `SELECT * FROM layouts WHERE scope = 'user' AND owner_id = ?
           ORDER BY current DESC, name COLLATE NOCASE`,
        )
        .all(userId) as LayoutRow[]
    ).map(toLayout);
  }

  /** The shared layouts (every user can load them), by name. */
  listShared(): Layout[] {
    return (
      this.#db
        .prepare("SELECT * FROM layouts WHERE scope = 'shared' ORDER BY name COLLATE NOCASE")
        .all() as LayoutRow[]
    ).map(toLayout);
  }

  /** Published defaults, optionally only those of one role. */
  listRoleDefaults(role?: Role): Layout[] {
    const rows = (
      role
        ? this.#db.prepare("SELECT * FROM layouts WHERE scope = 'role' AND role = ?").all(role)
        : this.#db.prepare("SELECT * FROM layouts WHERE scope = 'role' ORDER BY role").all()
    ) as LayoutRow[];
    return rows.map(toLayout);
  }

  /** Every layout (Admins). */
  listAll(): Layout[] {
    return (
      this.#db
        .prepare(
          `SELECT * FROM layouts ORDER BY scope, role, owner_id, current DESC, name COLLATE NOCASE`,
        )
        .all() as LayoutRow[]
    ).map(toLayout);
  }

  roleDefault(role: Role): Layout | undefined {
    return this.listRoleDefaults(role)[0];
  }

  /** A user's working layout on one computer (`null`: the one from before computers). */
  currentOf(userId: string, computerId: string | null = null): Layout | undefined {
    const row = this.#db
      .prepare(
        `SELECT * FROM layouts WHERE scope = 'user' AND owner_id = ? AND current = 1
           AND COALESCE(computer_id, '') = ?`,
      )
      .get(userId, computerId ?? '') as LayoutRow | undefined;
    return row ? toLayout(row) : undefined;
  }

  /** Create a shared layout. */
  createShared(input: { name: string; payload: JsonValue }): Layout {
    const id = newId<LayoutId>();
    const at = nowIso(this.#now);
    try {
      this.#db
        .prepare(
          `INSERT INTO layouts (id, name, scope, owner_id, role, current, payload, created_at,
             updated_at)
           VALUES (?, ?, 'shared', NULL, NULL, 0, ?, ?, ?)`,
        )
        .run(id, input.name, JSON.stringify(input.payload), at, at);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw BeaconError.conflict(`A shared layout named "${input.name}" already exists`, {
          name: input.name,
        });
      }
      throw error;
    }
    return this.require(id);
  }

  /** Create a user layout, named or (with `current`) the working one. */
  createUserLayout(input: {
    ownerId: string;
    name: string;
    payload: JsonValue;
    current: boolean;
    computerId?: string | null;
  }): Layout {
    const id = newId<LayoutId>();
    const at = nowIso(this.#now);
    try {
      this.#db
        .prepare(
          `INSERT INTO layouts (id, name, scope, owner_id, role, current, computer_id, payload,
             created_at, updated_at)
           VALUES (?, ?, 'user', ?, NULL, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.current ? CURRENT_LAYOUT_NAME : input.name,
          input.ownerId,
          input.current ? 1 : 0,
          input.current ? (input.computerId ?? null) : null,
          JSON.stringify(input.payload),
          at,
          at,
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw BeaconError.conflict(`You already have a layout named "${input.name}"`, {
          name: input.name,
        });
      }
      throw error;
    }
    return this.require(id);
  }

  /** Change the name and/or payload of a layout. */
  update(
    id: string,
    patch: { name?: string | undefined; payload?: JsonValue | undefined },
  ): Layout {
    const current = this.require(id);
    try {
      this.#db
        .prepare('UPDATE layouts SET name = ?, payload = ?, updated_at = ? WHERE id = ?')
        .run(
          patch.name ?? current.name,
          JSON.stringify(patch.payload ?? current.payload),
          nowIso(this.#now),
          id,
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw BeaconError.conflict(`A layout named "${patch.name ?? ''}" already exists`, {
          name: patch.name,
        });
      }
      throw error;
    }
    return this.require(id);
  }

  /** Make `payload` the published default of `role` (replacing it in place). */
  publish(role: Role, name: string, payload: JsonValue): { layout: Layout; created: boolean } {
    const existing = this.roleDefault(role);
    if (existing) return { layout: this.update(existing.id, { name, payload }), created: false };
    const id = newId<LayoutId>();
    const at = nowIso(this.#now);
    this.#db
      .prepare(
        `INSERT INTO layouts (id, name, scope, owner_id, role, current, payload, created_at,
           updated_at)
         VALUES (?, ?, 'role', NULL, ?, 0, ?, ?, ?)`,
      )
      .run(id, name, role, JSON.stringify(payload), at, at);
    return { layout: this.require(id), created: true };
  }

  delete(id: string): boolean {
    return this.#db.prepare('DELETE FROM layouts WHERE id = ?').run(id).changes > 0;
  }
}
