import { BeaconError, pcoAppIdSchema, pcoSecretSchema, pcoTestResultSchema } from '@beacon/core';
import type {
  PcoPlanItem,
  PcoPlanSummary,
  PcoServiceType,
  PcoStatus,
  PcoTestResult,
} from '@beacon/core';
import type { FastifyBaseLogger } from 'fastify';
import type { Database as Db } from 'better-sqlite3';
import { z } from 'zod';
import type { SecretBox } from '../../system/secret-box.js';
import { PCO_DEFAULT_BASE_URL, PcoClient, PcoError } from './pco-client.js';
import type { PcoClientOptions, PcoFetch } from './pco-client.js';

/** Settings-table key of the stored connection. Not part of `settingsSchema`: never listed by `GET /settings`. */
export const PCO_SETTINGS_KEY = 'integrations.pco';

const connection = {
  appId: pcoAppIdSchema,
  lastTest: pcoTestResultSchema.nullable().default(null),
};
const storedSchema = z.object({ ...connection, sealedSecret: z.string() });
/** How it was stored up to 0.34: the secret as it is. */
const plainSchema = z.object({ ...connection, secret: pcoSecretSchema });
type Stored = z.infer<typeof plainSchema>;

export interface PcoServiceOptions {
  db: Db;
  /** Encrypts the secret in the database. */
  secrets: SecretBox;
  logger: FastifyBaseLogger;
  now: () => number;
  /** Default `BEACON_PCO_BASE_URL`, else the real Planning Center API. */
  baseUrl?: string;
  /** Replaceable in tests (never contact the real API there). */
  fetch?: PcoFetch;
  timeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Only https, except a loopback host (a local mock or proxy). */
function checkBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid Planning Center base URL "${raw}"`);
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('The Planning Center base URL must use https (http only for localhost)');
  }
  return raw;
}

/** The Planning Center connection of this Beacon: stored token, status and the read API. */
export class PcoService {
  readonly #db: Db;
  readonly #secrets: SecretBox;
  readonly #logger: FastifyBaseLogger;
  readonly #now: () => number;
  readonly #baseUrl: string;
  readonly #clientOptions: Pick<
    PcoClientOptions,
    'fetch' | 'timeoutMs' | 'maxRetries' | 'maxRetryDelayMs' | 'sleep'
  >;

  constructor(options: PcoServiceOptions) {
    this.#db = options.db;
    this.#secrets = options.secrets;
    this.#logger = options.logger;
    this.#now = options.now;
    this.#baseUrl = checkBaseUrl(
      options.baseUrl ?? process.env['BEACON_PCO_BASE_URL'] ?? PCO_DEFAULT_BASE_URL,
    );
    this.#clientOptions = {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      ...(options.maxRetryDelayMs !== undefined
        ? { maxRetryDelayMs: options.maxRetryDelayMs }
        : {}),
      ...(options.sleep ? { sleep: options.sleep } : {}),
    };
    this.#sealOldSecret();
    if (this.#row() !== undefined && !this.#load()) {
      this.#logger.warn(
        'The Planning Center secret cannot be read. Connect Planning Center again.',
      );
    }
  }

  // ---- storage --------------------------------------------------------------------------------

  #row(): unknown {
    const row = this.#db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(PCO_SETTINGS_KEY) as { value: string } | undefined;
    return row && (JSON.parse(row.value) as unknown);
  }

  #load(): Stored | null {
    const parsed = storedSchema.safeParse(this.#row());
    if (!parsed.success) return null;
    const { sealedSecret, ...rest } = parsed.data;
    const secret = this.#secrets.open(sealedSecret, PCO_SETTINGS_KEY);
    return secret === undefined ? null : { ...rest, secret };
  }

  /** Encrypt a secret stored by an older Beacon, and wipe what is left of it in the file. */
  #sealOldSecret(): void {
    const old = plainSchema.safeParse(this.#row());
    if (!old.success) return;
    try {
      this.#save(old.data);
      this.#db.exec('VACUUM');
      this.#db.pragma('wal_checkpoint(TRUNCATE)');
    } catch (error) {
      this.#logger.warn({ err: error }, 'could not encrypt the stored Planning Center secret');
    }
  }

  #save({ secret, ...rest }: Stored): void {
    const value: z.infer<typeof storedSchema> = {
      ...rest,
      sealedSecret: this.#secrets.seal(secret, PCO_SETTINGS_KEY),
    };
    this.#db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(PCO_SETTINGS_KEY, JSON.stringify(value), new Date(this.#now()).toISOString());
  }

  // ---- status & connection --------------------------------------------------------------------

  /** What any API may show: never the secret. */
  status(): PcoStatus {
    const stored = this.#load();
    return stored
      ? { configured: true, appId: stored.appId, lastTest: stored.lastTest }
      : { configured: false, appId: null, lastTest: null };
  }

  get configured(): boolean {
    return this.#load() !== null;
  }

  /** Store a token (replacing any earlier one) and, with `verify`, test it. */
  async configure(appId: string, secret: string, verify = true): Promise<PcoStatus> {
    this.#save({ appId, secret, lastTest: null });
    return verify ? this.test() : this.status();
  }

  disconnect(): PcoStatus {
    this.#db.prepare('DELETE FROM settings WHERE key = ?').run(PCO_SETTINGS_KEY);
    return this.status();
  }

  /** Call Planning Center and remember the result. Failures are reported in the status. */
  async test(): Promise<PcoStatus> {
    const stored = this.#requireStored();
    let result: PcoTestResult;
    try {
      const { organization } = await this.#newClient(stored).test();
      result = {
        at: new Date(this.#now()).toISOString(),
        ok: true,
        message: organization ? `Connected to ${organization}` : 'Connected to Planning Center',
        organization,
      };
    } catch (error) {
      if (!(error instanceof PcoError)) throw error;
      result = {
        at: new Date(this.#now()).toISOString(),
        ok: false,
        message: error.message,
        organization: null,
      };
    }
    this.#save({ ...stored, lastTest: result });
    return this.status();
  }

  #requireStored(): Stored {
    const stored = this.#load();
    if (!stored) {
      throw BeaconError.conflict(
        'Planning Center is not connected. Add a Personal Access Token in the Planning Center settings.',
        { pco: 'not_configured' },
      );
    }
    return stored;
  }

  #newClient(stored: Stored): PcoClient {
    return new PcoClient({
      appId: stored.appId,
      secret: stored.secret,
      baseUrl: this.#baseUrl,
      ...this.#clientOptions,
    });
  }

  // ---- read API (errors are BeaconErrors) -----------------------------------------------------

  async #call<T>(fn: (client: PcoClient) => Promise<T>): Promise<T> {
    const client = this.#newClient(this.#requireStored());
    try {
      return await fn(client);
    } catch (error) {
      throw this.#toBeaconError(error);
    }
  }

  #toBeaconError(error: unknown): unknown {
    if (!(error instanceof PcoError)) return error;
    const details = { pco: error.kind, ...(error.status ? { status: error.status } : {}) };
    switch (error.kind) {
      case 'auth':
        return BeaconError.conflict(
          'Planning Center rejected the token. Check the Application ID and Secret in the Planning Center settings.',
          details,
        );
      case 'forbidden':
        return BeaconError.conflict(error.message, details);
      case 'not_found':
        return BeaconError.notFound(
          'Planning Center does not have that service type or plan',
          details,
        );
      case 'rate_limited':
        return BeaconError.rateLimited(error.message, {
          ...details,
          ...(error.retryAfterSec !== undefined ? { retryAfterSec: error.retryAfterSec } : {}),
        });
      default:
        this.#logger.warn(
          { kind: error.kind, status: error.status },
          `planning center: ${error.message}`,
        );
        return new BeaconError('INTERNAL', error.message, { details });
    }
  }

  listServiceTypes(): Promise<PcoServiceType[]> {
    return this.#call((c) => c.listServiceTypes());
  }

  listPlans(
    serviceTypeId: string,
    options: { future?: boolean; limit?: number } = {},
  ): Promise<PcoPlanSummary[]> {
    return this.#call((c) => c.listPlans(serviceTypeId, options));
  }

  getPlan(serviceTypeId: string, planId: string): Promise<PcoPlanSummary> {
    return this.#call((c) => c.getPlan(serviceTypeId, planId));
  }

  listItems(serviceTypeId: string, planId: string): Promise<PcoPlanItem[]> {
    return this.#call((c) => c.listItems(serviceTypeId, planId));
  }
}
