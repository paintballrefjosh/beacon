import {
  BeaconError,
  effectivePermissions,
  hasPermission,
  tokenRolePermissions,
} from '@beacon/core';
import type {
  Actor,
  ApiToken,
  Permission,
  Role,
  RolePermissionOverrides,
  User,
} from '@beacon/core';
import { FailureThrottle } from './throttle.js';
import type { ThrottleOptions } from './throttle.js';
import { PIN_MIN_LENGTH, burnVerification, hashSecret, verifySecret } from './passwords.js';
import type { NewCredential } from './passwords.js';
import { publicToken, publicUser } from '../system/accounts-store.js';
import type { TokenRecord, UserRecord } from '../system/accounts-store.js';
import type { SystemDb } from '../system/system-db.js';
import { randomToken, sha256Hex } from '../system/util.js';

export const TOKEN_PREFIX = 'bcn_';

export interface AuthOptions {
  now?: () => number;
  /** Absolute session lifetime. Default 14 days. */
  sessionTtlMs?: number;
  /** Lockout for repeated failures per user + IP. Defaults: 5 failures, 30 s doubling to 15 min. */
  userThrottle?: Partial<ThrottleOptions>;
  /** Looser per-IP lockout that stops one address spraying many user names. */
  ipThrottle?: Partial<ThrottleOptions>;
  /** Minimum gap between `last_used` / `last_seen` writes. Default 60 s. */
  touchIntervalMs?: number;
}

export interface LoginResult {
  user: User;
  /** Set when an Admin signed in with a PIN shorter than Admins now need: that length. */
  adminPinLength?: number;
  /** The raw session id for the cookie. Only its hash is stored. */
  sessionId: string;
  expiresAt: Date;
}

export interface Credentials {
  /** `Authorization: Bearer` value or `?token=`. */
  token?: string | undefined;
  /** The session cookie value. */
  sessionId?: string | undefined;
}

export interface Authenticated {
  actor: Actor;
  /** Present for sessions. */
  user?: User;
  /** Present for tokens. */
  token?: ApiToken;
  sessionIdHash?: string;
}

const DAY = 24 * 60 * 60 * 1000;

const ROLE_RANK: Record<Role, number> = { operator: 0, programmer: 1, admin: 2 };

/**
 * What wrong guesses are counted under. The stored hash is part of it, so a new PIN or password
 * starts without the old one's lockout, also when `reset-pin` set it from outside this process.
 */
function throttleKey(name: string, ip: string, record: UserRecord | undefined): string {
  return `${name.toLowerCase()}|${ip}|${record?.secretHash ?? ''}`;
}

/** Authentication, sessions, API tokens and account administration. */
export class AuthService {
  readonly #sys: SystemDb;
  readonly #now: () => number;
  readonly #sessionTtlMs: number;
  readonly #touchIntervalMs: number;
  readonly #userThrottle: FailureThrottle;
  readonly #ipThrottle: FailureThrottle;
  readonly #tokenTouched = new Map<string, number>();

  constructor(sys: SystemDb, options: AuthOptions = {}) {
    this.#sys = sys;
    // Tokens of accounts deleted before deleting an account revoked them.
    sys.tokens.revokeOrphans();
    this.#now = options.now ?? Date.now;
    this.#sessionTtlMs = options.sessionTtlMs ?? 14 * DAY;
    this.#touchIntervalMs = options.touchIntervalMs ?? 60_000;
    this.#userThrottle = new FailureThrottle({
      threshold: 5,
      baseDelayMs: 30_000,
      maxDelayMs: 15 * 60_000,
      forgetAfterMs: 60 * 60_000,
      now: this.#now,
      ...options.userThrottle,
    });
    this.#ipThrottle = new FailureThrottle({
      threshold: 25,
      baseDelayMs: 30_000,
      maxDelayMs: 15 * 60_000,
      forgetAfterMs: 60 * 60_000,
      now: this.#now,
      ...options.ipThrottle,
    });
  }

  get sessionTtlMs(): number {
    return this.#sessionTtlMs;
  }

  // ---- permissions -------------------------------------------------------------------------

  roleOverrides(): RolePermissionOverrides {
    return this.#sys.roleOverrides.get();
  }

  /** A role's effective permissions: defaults plus the admin's overrides. */
  permissionsForRole(role: Role): Permission[] {
    return effectivePermissions(role, this.roleOverrides());
  }

  /** What an API token with this role may do (`programmer.live` is its own switch there). */
  #tokenRolePermissions(role: Role): Permission[] {
    return tokenRolePermissions(role, this.roleOverrides());
  }

  // ---- accounts ----------------------------------------------------------------------------

  needsSetup(): boolean {
    return this.#sys.users.count() === 0;
  }

  /** The shortest PIN an account with this role may be given. */
  pinLengthFor(role: Role): number {
    return role === 'admin' ? this.#sys.settings.get('security.adminPinLength') : PIN_MIN_LENGTH;
  }

  #checkPinLength(role: Role, credential: NewCredential | undefined): void {
    const min = this.pinLengthFor(role);
    if (credential?.kind === 'pin' && credential.secret.length < min) {
      throw BeaconError.validation(`The PIN of an Admin needs at least ${min} digits`);
    }
  }

  async createUser(input: {
    name: string;
    role: Role;
    credential: NewCredential;
    layoutLocked?: boolean | undefined;
  }): Promise<User> {
    this.#checkPinLength(input.role, input.credential);
    const secretHash = await hashSecret(input.credential.secret);
    return publicUser(
      this.#sys.users.create({
        name: input.name,
        role: input.role,
        credentialKind: input.credential.kind,
        secretHash,
        layoutLocked: input.layoutLocked,
      }),
    );
  }

  /** First-run bootstrap: creates the first Admin, and refuses once any user exists. */
  async bootstrapAdmin(input: { name: string; credential: NewCredential }): Promise<User> {
    if (!this.needsSetup()) throw BeaconError.conflict('Setup has already been completed');
    const secretHash = await hashSecret(input.credential.secret);
    // Re-check after the (async) hash: two racing setups must not both succeed.
    if (!this.needsSetup()) throw BeaconError.conflict('Setup has already been completed');
    return publicUser(
      this.#sys.users.create({
        name: input.name,
        role: 'admin',
        credentialKind: input.credential.kind,
        secretHash,
      }),
    );
  }

  listUsers(): User[] {
    return this.#sys.users.list().map(publicUser);
  }

  getUser(id: string): User {
    return publicUser(this.#sys.users.require(id));
  }

  async updateUser(
    id: string,
    patch: {
      name?: string;
      role?: Role;
      disabled?: boolean;
      layoutLocked?: boolean;
      credential?: NewCredential;
    },
  ): Promise<User> {
    const current = this.#sys.users.require(id);
    const losesAdmin =
      current.role === 'admin' &&
      !current.disabled &&
      ((patch.role !== undefined && patch.role !== 'admin') || patch.disabled === true);
    if (losesAdmin && this.#sys.users.countEnabledAdmins(id) === 0) {
      throw BeaconError.conflict('There must always be at least one enabled Admin');
    }
    this.#checkPinLength(patch.role ?? current.role, patch.credential);
    const secretHash = patch.credential ? await hashSecret(patch.credential.secret) : undefined;
    const updated = this.#sys.users.update(id, {
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {}),
      ...(patch.layoutLocked !== undefined ? { layoutLocked: patch.layoutLocked } : {}),
      ...(patch.credential && secretHash
        ? { credentialKind: patch.credential.kind, secretHash }
        : {}),
    });
    if (patch.credential || patch.disabled === true) this.#sys.sessions.deleteForUser(id);
    return publicUser(updated);
  }

  deleteUser(id: string): void {
    const current = this.#sys.users.require(id);
    if (
      current.role === 'admin' &&
      !current.disabled &&
      this.#sys.users.countEnabledAdmins(id) === 0
    ) {
      throw BeaconError.conflict('There must always be at least one enabled Admin');
    }
    this.#sys.users.delete(id);
    this.#sys.tokens.revokeOrphans();
  }

  setRoleOverrides(overrides: RolePermissionOverrides): RolePermissionOverrides {
    this.#sys.roleOverrides.set(overrides);
    return this.#sys.roleOverrides.get();
  }

  // ---- login / sessions --------------------------------------------------------------------

  /**
   * Verify a name + PIN/password and open a session. Failures (unknown user, wrong secret,
   * disabled account) are indistinguishable to the caller and count towards the lockout.
   */
  async login(input: {
    name: string;
    secret: string;
    ip?: string | undefined;
    userAgent?: string | undefined;
  }): Promise<LoginResult> {
    const ip = input.ip ?? 'unknown';
    const record = this.#sys.users.getByName(input.name);
    const userKey = throttleKey(input.name, ip, record);
    // Both count the attempt before the (slow) hash, so simultaneous guesses cannot slip through.
    const endUser = this.#userThrottle.begin(userKey);
    let endIp: (() => void) | undefined;
    try {
      endIp = this.#ipThrottle.begin(ip);
      let ok = false;
      if (record && !record.disabled) ok = await verifySecret(record.secretHash, input.secret);
      else await burnVerification(input.secret);

      if (!ok || !record) {
        this.#userThrottle.fail(userKey);
        this.#ipThrottle.fail(ip);
        throw BeaconError.unauthorized('Invalid name or PIN/password');
      }
      this.#userThrottle.succeed(userKey);
    } finally {
      endUser();
      endIp?.();
    }

    const sessionId = randomToken(32);
    this.#sys.sessions.create(sha256Hex(sessionId), record.id, this.#sessionTtlMs, {
      ip: input.ip,
      userAgent: input.userAgent,
    });
    this.#sys.users.touchLogin(record.id);
    this.#sys.sessions.purgeExpired();
    const min = this.pinLengthFor(record.role);
    return {
      user: publicUser(this.#sys.users.require(record.id)),
      ...(record.credentialKind === 'pin' && input.secret.length < min
        ? { adminPinLength: min }
        : {}),
      sessionId,
      expiresAt: new Date(this.#now() + this.#sessionTtlMs),
    };
  }

  /**
   * A signed-in user replaces their own PIN or password. The current one is asked for, so someone
   * at an unattended screen cannot take the account over; wrong answers count towards the same
   * lockout as signing in. Every other session of the user ends, this one stays.
   */
  async changeOwnCredential(input: {
    userId: string;
    sessionId: string;
    current: string;
    credential: NewCredential;
    ip?: string | undefined;
  }): Promise<User> {
    const record = this.#sys.users.require(input.userId);
    this.#checkPinLength(record.role, input.credential);
    const key = throttleKey(record.name, input.ip ?? 'unknown', record);
    const end = this.#userThrottle.begin(key);
    try {
      if (!(await verifySecret(record.secretHash, input.current))) {
        this.#userThrottle.fail(key);
        throw BeaconError.validation('The current PIN or password is wrong');
      }
      this.#userThrottle.succeed(key);
    } finally {
      end();
    }
    const secretHash = await hashSecret(input.credential.secret);
    // An Admin may have reset or disabled the account during the (slow) hashing: theirs wins.
    const latest = this.#sys.users.require(input.userId);
    if (latest.disabled || latest.secretHash !== record.secretHash) {
      throw BeaconError.conflict('This account was changed meanwhile. Sign in again.');
    }
    const updated = this.#sys.users.update(input.userId, {
      credentialKind: input.credential.kind,
      secretHash,
    });
    this.#sys.sessions.deleteOthers(input.userId, sha256Hex(input.sessionId));
    return publicUser(updated);
  }

  /** Open a session for a user without a login attempt (first-run setup). */
  openSession(userId: string, meta: { ip?: string; userAgent?: string } = {}): LoginResult {
    const user = this.#sys.users.require(userId);
    const sessionId = randomToken(32);
    this.#sys.sessions.create(sha256Hex(sessionId), user.id, this.#sessionTtlMs, meta);
    this.#sys.users.touchLogin(user.id);
    return {
      user: publicUser(user),
      sessionId,
      expiresAt: new Date(this.#now() + this.#sessionTtlMs),
    };
  }

  logout(sessionId: string): void {
    this.#sys.sessions.delete(sha256Hex(sessionId));
  }

  // ---- tokens ------------------------------------------------------------------------------

  /**
   * Create an API token. The secret is returned here and nowhere else: only its SHA-256 is
   * stored (tokens are 256 random bits, so a fast hash is safe). A creator can only hand out
   * permissions they hold themselves.
   */
  createToken(
    creator: Actor,
    input: {
      name: string;
      /** Role to inherit permissions from. Exclusive with `permissions`. */
      role?: Role | undefined;
      /** Custom permission set (non-empty). The token then has `role: null`. */
      permissions?: Permission[] | undefined;
      expiresAt?: string | undefined;
    },
  ): { token: ApiToken; secret: string } {
    if (creator.kind !== 'user') {
      throw BeaconError.forbidden('Only a signed-in user can create API tokens');
    }
    if ((input.role === undefined) === (input.permissions === undefined)) {
      throw BeaconError.validation('Give either a role or a custom permissions list');
    }
    if (input.permissions?.length === 0) {
      throw BeaconError.validation('A custom permissions list must not be empty');
    }
    const granted = input.permissions ?? this.#tokenRolePermissions(input.role as Role);
    const missing = granted.filter((p) => !hasPermission(creator, p));
    if (missing.length > 0) {
      throw BeaconError.forbidden(
        `You cannot grant permissions you do not have: ${missing.join(', ')}`,
      );
    }
    if (input.expiresAt && Date.parse(input.expiresAt) <= this.#now()) {
      throw BeaconError.validation('expiresAt must be in the future');
    }
    const secret = `${TOKEN_PREFIX}${randomToken(32)}`;
    const record = this.#sys.tokens.create({
      name: input.name,
      secretHash: sha256Hex(secret),
      role: input.permissions ? null : (input.role ?? null),
      permissions: input.permissions,
      createdBy: creator.id,
      expiresAt: input.expiresAt,
    });
    return { token: publicToken(record), secret };
  }

  listTokens(): ApiToken[] {
    return this.#sys.tokens.list().map(publicToken);
  }

  revokeToken(id: string): ApiToken {
    const token = this.#sys.tokens.require(id);
    this.#sys.tokens.revoke(token.id);
    return publicToken(this.#sys.tokens.require(id));
  }

  // ---- authentication ----------------------------------------------------------------------

  /**
   * Resolve credentials to an actor. Returns `null` when none were presented (or a session is
   * unknown/expired); throws `UNAUTHORIZED` for a presented token that is bad, revoked or
   * expired, so a script gets a clear message instead of silently acting as nobody.
   */
  authenticate(credentials: Credentials): Authenticated | null {
    if (credentials.token) return this.#authenticateToken(credentials.token);
    if (credentials.sessionId) return this.#authenticateSession(credentials.sessionId);
    return null;
  }

  #authenticateToken(secret: string): Authenticated {
    const record = this.#sys.tokens.getBySecretHash(sha256Hex(secret));
    if (!record) throw BeaconError.unauthorized('Invalid API token');
    if (record.revokedAt) throw BeaconError.unauthorized('API token has been revoked');
    if (record.expiresAt && Date.parse(record.expiresAt) <= this.#now()) {
      throw BeaconError.unauthorized('API token has expired');
    }
    const creator = this.#sys.users.get(record.createdBy);
    if (!creator || creator.disabled) {
      throw BeaconError.unauthorized('The account that created this API token is not active');
    }
    this.#touchToken(record);
    return { actor: this.#tokenActor(record, creator), token: publicToken(record) };
  }

  #touchToken(record: TokenRecord): void {
    const now = this.#now();
    const last = this.#tokenTouched.get(record.id);
    if (last !== undefined && now - last < this.#touchIntervalMs) return;
    this.#tokenTouched.set(record.id, now);
    this.#sys.tokens.touchLastUsed(record.id);
  }

  /**
   * A token never has more than its creator has now, so changing someone's role also changes what
   * their tokens may do.
   */
  #tokenActor(record: TokenRecord, creator: UserRecord): Actor {
    const role =
      record.role && ROLE_RANK[record.role] > ROLE_RANK[creator.role] ? creator.role : record.role;
    const granted = record.permissions ?? (role ? this.#tokenRolePermissions(role) : []);
    const held = new Set([
      ...this.permissionsForRole(creator.role),
      ...this.#tokenRolePermissions(creator.role),
    ]);
    return {
      kind: 'token',
      id: record.id,
      displayName: record.name,
      role,
      permissions: granted.filter((permission) => held.has(permission)),
      via: 'api',
    };
  }

  #authenticateSession(sessionId: string): Authenticated | null {
    const idHash = sha256Hex(sessionId);
    const session = this.#sys.sessions.get(idHash);
    if (!session) return null;
    const now = this.#now();
    if (Date.parse(session.expiresAt) <= now) {
      this.#sys.sessions.delete(idHash);
      return null;
    }
    const user = this.#sys.users.get(session.userId);
    if (!user || user.disabled) {
      this.#sys.sessions.delete(idHash);
      return null;
    }
    if (now - Date.parse(session.lastSeenAt) >= this.#touchIntervalMs) {
      this.#sys.sessions.touch(idHash);
    }
    return { actor: this.#userActor(user), user: publicUser(user), sessionIdHash: idHash };
  }

  #userActor(user: UserRecord): Actor {
    return {
      kind: 'user',
      id: user.id,
      displayName: user.name,
      role: user.role,
      permissions: this.permissionsForRole(user.role),
      via: 'ui',
    };
  }
}
