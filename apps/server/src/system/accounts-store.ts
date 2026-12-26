import { BeaconError, PERMISSIONS, newId, rolePermissionOverridesSchema } from '@beacon/core';
import type {
  ApiToken,
  Permission,
  Role,
  RolePermissionOverrides,
  TokenId,
  User,
  UserId,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { isUniqueViolation, nowIso } from './util.js';

export type CredentialKind = 'pin' | 'password';

/** A user row including its credential hash. Never leaves the server. */
export interface UserRecord extends User {
  credentialKind: CredentialKind;
  secretHash: string;
}

interface UserRow {
  id: string;
  name: string;
  role: Role;
  credential_kind: CredentialKind;
  secret_hash: string;
  disabled: number;
  layout_locked: number;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
}

function toUser(row: UserRow): UserRecord {
  const user: UserRecord = {
    id: row.id as UserId,
    name: row.name,
    role: row.role,
    disabled: row.disabled === 1,
    layoutLocked: row.layout_locked === 1,
    createdAt: row.created_at,
    credentialKind: row.credential_kind,
    secretHash: row.secret_hash,
  };
  if (row.last_login_at) user.lastLoginAt = row.last_login_at;
  return user;
}

/** Strip the credential from a record. */
export function publicUser(record: UserRecord): User {
  const { credentialKind: _kind, secretHash: _hash, ...user } = record;
  return user;
}

export interface NewUser {
  name: string;
  role: Role;
  credentialKind: CredentialKind;
  secretHash: string;
  layoutLocked?: boolean | undefined;
}

export interface UserPatch {
  name?: string;
  role?: Role;
  disabled?: boolean;
  layoutLocked?: boolean;
  credentialKind?: CredentialKind;
  secretHash?: string;
}

export class UserStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number) {
    this.#db = db;
    this.#now = now;
  }

  count(): number {
    return (this.#db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
  }

  /** Enabled admins, optionally ignoring one user (used to protect the last admin). */
  countEnabledAdmins(exceptId?: string): number {
    return (
      this.#db
        .prepare(
          "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?",
        )
        .get(exceptId ?? '') as { n: number }
    ).n;
  }

  create(input: NewUser): UserRecord {
    const id = newId<UserId>();
    const at = nowIso(this.#now);
    try {
      this.#db
        .prepare(
          `INSERT INTO users (id, name, role, credential_kind, secret_hash, layout_locked,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.role,
          input.credentialKind,
          input.secretHash,
          input.layoutLocked ? 1 : 0,
          at,
          at,
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw BeaconError.conflict(`A user named "${input.name}" already exists`);
      }
      throw error;
    }
    return this.require(id);
  }

  get(id: string): UserRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    return row ? toUser(row) : undefined;
  }

  require(id: string): UserRecord {
    const user = this.get(id);
    if (!user) throw BeaconError.notFound('User not found', { id });
    return user;
  }

  getByName(name: string): UserRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM users WHERE name = ?').get(name) as
      UserRow | undefined;
    return row ? toUser(row) : undefined;
  }

  list(): UserRecord[] {
    return (this.#db.prepare('SELECT * FROM users ORDER BY created_at, id').all() as UserRow[]).map(
      toUser,
    );
  }

  update(id: string, patch: UserPatch): UserRecord {
    const current = this.require(id);
    const next = {
      name: patch.name ?? current.name,
      role: patch.role ?? current.role,
      disabled: patch.disabled ?? current.disabled,
      layoutLocked: patch.layoutLocked ?? current.layoutLocked ?? false,
      credentialKind: patch.credentialKind ?? current.credentialKind,
      secretHash: patch.secretHash ?? current.secretHash,
    };
    try {
      this.#db
        .prepare(
          `UPDATE users SET name = ?, role = ?, disabled = ?, layout_locked = ?,
             credential_kind = ?, secret_hash = ?, updated_at = ? WHERE id = ?`,
        )
        .run(
          next.name,
          next.role,
          next.disabled ? 1 : 0,
          next.layoutLocked ? 1 : 0,
          next.credentialKind,
          next.secretHash,
          nowIso(this.#now),
          id,
        );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw BeaconError.conflict(`A user named "${next.name}" already exists`);
      }
      throw error;
    }
    return this.require(id);
  }

  delete(id: string): boolean {
    return this.#db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  }

  touchLogin(id: string): void {
    this.#db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(this.#now), id);
  }
}

export interface SessionRecord {
  idHash: string;
  userId: UserId;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
}

interface SessionRow {
  id_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
  last_seen_at: string;
}

export class SessionStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number) {
    this.#db = db;
    this.#now = now;
  }

  create(
    idHash: string,
    userId: string,
    ttlMs: number,
    meta: { ip?: string | undefined; userAgent?: string | undefined } = {},
  ): SessionRecord {
    const at = this.#now();
    this.#db
      .prepare(
        `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        idHash,
        userId,
        nowIso(() => at),
        nowIso(() => at + ttlMs),
        nowIso(() => at),
        meta.ip ?? null,
        meta.userAgent?.slice(0, 300) ?? null,
      );
    return this.get(idHash) as SessionRecord;
  }

  get(idHash: string): SessionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(idHash) as
      SessionRow | undefined;
    if (!row) return undefined;
    return {
      idHash: row.id_hash,
      userId: row.user_id as UserId,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      lastSeenAt: row.last_seen_at,
    };
  }

  touch(idHash: string): void {
    this.#db
      .prepare('UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?')
      .run(nowIso(this.#now), idHash);
  }

  delete(idHash: string): void {
    this.#db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
  }

  deleteForUser(userId: string): void {
    this.#db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  /** End every session of a user but one. */
  deleteOthers(userId: string, keepIdHash: string): void {
    this.#db
      .prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash <> ?')
      .run(userId, keepIdHash);
  }

  purgeExpired(): number {
    return this.#db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowIso(this.#now))
      .changes;
  }
}

export interface TokenRecord extends ApiToken {
  secretHash: string;
}

interface TokenRow {
  id: string;
  name: string;
  secret_hash: string;
  role: Role | null;
  permissions: string | null;
  created_by: string;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
}

function toToken(row: TokenRow): TokenRecord {
  const token: TokenRecord = {
    id: row.id as TokenId,
    name: row.name,
    role: row.role,
    createdBy: row.created_by as UserId,
    createdAt: row.created_at,
    secretHash: row.secret_hash,
  };
  if (row.permissions) {
    // A token may hold a key that no longer exists (`programmer.blind`, until 0.30).
    const stored = JSON.parse(row.permissions) as Permission[];
    token.permissions = stored.filter((p) => PERMISSIONS.includes(p));
  }
  if (row.expires_at) token.expiresAt = row.expires_at;
  if (row.last_used_at) token.lastUsedAt = row.last_used_at;
  if (row.revoked_at) token.revokedAt = row.revoked_at;
  return token;
}

export function publicToken(record: TokenRecord): ApiToken {
  const { secretHash: _hash, ...token } = record;
  return token;
}

export interface NewToken {
  name: string;
  secretHash: string;
  /** Exactly one of `role` (non-null) or a non-empty `permissions` list. */
  role: Role | null;
  permissions?: Permission[] | undefined;
  createdBy: string;
  expiresAt?: string | undefined;
}

export class TokenStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number) {
    this.#db = db;
    this.#now = now;
  }

  create(input: NewToken): TokenRecord {
    const id = newId<TokenId>();
    this.#db
      .prepare(
        `INSERT INTO api_tokens (id, name, secret_hash, role, permissions, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.secretHash,
        input.permissions ? null : input.role,
        input.permissions ? JSON.stringify(input.permissions) : null,
        input.createdBy,
        nowIso(this.#now),
        input.expiresAt ?? null,
      );
    return this.require(id);
  }

  get(id: string): TokenRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id) as
      TokenRow | undefined;
    return row ? toToken(row) : undefined;
  }

  require(id: string): TokenRecord {
    const token = this.get(id);
    if (!token) throw BeaconError.notFound('Token not found', { id });
    return token;
  }

  getBySecretHash(hash: string): TokenRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM api_tokens WHERE secret_hash = ?').get(hash) as
      TokenRow | undefined;
    return row ? toToken(row) : undefined;
  }

  list(): TokenRecord[] {
    return (
      this.#db.prepare('SELECT * FROM api_tokens ORDER BY created_at, id').all() as TokenRow[]
    ).map(toToken);
  }

  /** Revoke a token. Returns false if it was already revoked. */
  revoke(id: string): boolean {
    return (
      this.#db
        .prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(nowIso(this.#now), id).changes > 0
    );
  }

  /** Revoke every token whose creator no longer has an account. */
  revokeOrphans(): void {
    this.#db
      .prepare(
        `UPDATE api_tokens SET revoked_at = ?
         WHERE revoked_at IS NULL AND created_by NOT IN (SELECT id FROM users)`,
      )
      .run(nowIso(this.#now));
  }

  touchLastUsed(id: string): void {
    this.#db
      .prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?')
      .run(nowIso(this.#now), id);
  }
}

export class RoleOverrideStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  get(): RolePermissionOverrides {
    const rows = this.#db
      .prepare('SELECT role, permission, granted FROM role_permission_overrides')
      .all() as { role: Role; permission: Permission; granted: number }[];
    const overrides: Record<string, Record<string, boolean>> = {};
    for (const row of rows) {
      if (!PERMISSIONS.includes(row.permission)) continue;
      (overrides[row.role] ??= {})[row.permission] = row.granted === 1;
    }
    return rolePermissionOverridesSchema.parse(overrides);
  }

  /** Replace all overrides. */
  set(overrides: RolePermissionOverrides): void {
    const insert = this.#db.prepare(
      'INSERT INTO role_permission_overrides (role, permission, granted) VALUES (?, ?, ?)',
    );
    this.#db.transaction(() => {
      this.#db.prepare('DELETE FROM role_permission_overrides').run();
      for (const [role, toggles] of Object.entries(overrides)) {
        for (const [permission, granted] of Object.entries(toggles ?? {})) {
          if (typeof granted === 'boolean') insert.run(role, permission, granted ? 1 : 0);
        }
      }
    })();
  }
}
