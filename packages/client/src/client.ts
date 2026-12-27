import {
  BeaconError,
  artnetAssignResultSchema,
  artnetSnapshotSchema,
  actorSchema,
  apiTokenSchema,
  auditEntrySchema,
  commandDescriptorSchema,
  errorShapeSchema,
  enttecOutputStatusSchema,
  fixtureValuesSchema,
  getCommandDefinition,
  ignoredConsoleSchema,
  inputSourceSchema,
  inputValuesSchema,
  pcoPlanItemSchema,
  pcoPlanSummarySchema,
  pcoServiceTypeSchema,
  pcoStatusSchema,
  inputViewSchema,
  rdmDeviceViewSchema,
  rdmLineSchema,
  serialDevicesSchema,
  networkMidiPeerSchema,
  outputConfigSchema,
  playbackStateSchema,
  programDiagnosticsSchema,
  programmerBufferSchema,
  reviewListSchema,
  layoutIdSchema,
  layoutSchema,
  rolePermissionsSchema,
  showIdSchema,
  showLockInfoSchema,
  showLockStateSchema,
  uiSettingsSchema,
  showPartsSchema,
  presetUnlinkModeSchema,
  backupStateSchema,
  tlsStatusSchema,
  showSchema,
  vistaFileSchema,
  vistaImportResultSchema,
  vistaReportSchema,
  snapshotSchema,
  statePreviewSchema,
  bindingSchema,
  proPresenterConnectionViewSchema,
  proPresenterPresentationViewSchema,
  proPresenterTriggerSchema,
  surfacePortsSchema,
  surfaceViewSchema,
  timecodeSourceStatusSchema,
  userSchema,
  mvrUploadSchema,
  storedModelSchema,
  venueIdSchema,
  venueSceneSchema,
  venueSchema,
} from '@beacon/core';
import type {
  ActorSummary,
  AnyCommandDefinition,
  AuditEntry,
  AuditLimitFilter,
  Layout,
  CommandName,
  CommandOutput,
  CommandRawInput,
  ArtnetAssign,
  OutputConfig,
  SceneUnit,
  ShowId,
  VenueId,
  cueIdSchema,
  cuelistIdSchema,
  roleSchema,
  VistaImportInput,
} from '@beacon/core';
import { surfaceTemplateSchema } from '@beacon/surfaces';
import { z } from 'zod';
import { parseOutput } from './commands.js';
import type { InputFor, OutputFor, RawCommandRunner } from './commands.js';
import { BeaconSocket } from './socket.js';
import type { BeaconSocketOptions } from './socket.js';

export const API_PREFIX = '/api/v1';
export const SESSION_COOKIE = 'beacon_session';

/** The content type for a room model upload: from the file name, else from the first bytes. */
function modelContentType(file: Blob | ArrayBuffer | Uint8Array, name: string): string {
  if (/\.glb$/i.test(name)) return 'model/gltf-binary';
  if (/\.gltf$/i.test(name)) return 'model/gltf+json';
  if (file instanceof Blob && file.type) return file.type;
  const head =
    file instanceof Uint8Array
      ? file
      : file instanceof ArrayBuffer
        ? new Uint8Array(file)
        : undefined;
  if (head && head.length >= 4) {
    if (head[0] === 0x67 && head[1] === 0x6c && head[2] === 0x54 && head[3] === 0x46) {
      return 'model/gltf-binary';
    }
    if (head[0] === 0x7b) return 'model/gltf+json';
  }
  return 'application/octet-stream';
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface BeaconClientOptions {
  /**
   * Server origin, e.g. `http://127.0.0.1:8080`. Leave empty in the browser to use the page's
   * own origin (cookies and the dev proxy then just work).
   */
  baseUrl?: string;
  /** API token (`Authorization: Bearer`). Without one the client relies on the session cookie. */
  token?: string;
  /** Override `fetch` (tests, custom agents). */
  fetch?: FetchLike;
  /** Default timeout for REST calls. 0 disables. Default 15 s. */
  timeoutMs?: number;
}

export const settingsSchema = z.looseObject({
  'network.host': z.string(),
  'network.port': z.number().int(),
  'network.https': z.boolean().default(false),
  'security.adminPinLength': z.number().int().default(4),
  'startup.mode': z.enum(['onOpen', 'onBoot']),
  'venue.createHouseLook': z.boolean(),
  'playback.backTimeSec': z.number().nullable(),
  'playback.backFromFirst': z.enum(['stay', 'release', 'last']),
  'presets.unlink': presetUnlinkModeSchema.default('type'),
  'playback.snapAt': z.union([z.literal(0), z.literal(0.5)]),
  'playback.restoreHouseReleaseSec': z.number(),
  'playback.confirmReleaseAll': z.boolean(),
  'playback.confirmRestoreHouse': z.boolean(),
  'mcp.enabled': z.boolean(),
  'mcp.requireReview': z.boolean(),
  'mcp.rateLimitPerMinute': z.number().int(),
  'mcp.allowedOrigins': z.array(z.string()),
  'autosave.enabled': z.boolean(),
  'autosave.intervalEnabled': z.boolean(),
  'autosave.intervalMinutes': z.number().int(),
  'autosave.onlyIfChanged': z.boolean(),
  'autosave.changesEnabled': z.boolean(),
  'autosave.changes': z.number().int(),
  'autosave.keep': z.number().int(),
  'restorePoints.showLock.enabled': z.boolean(),
  'restorePoints.showLock.onlyIfChanged': z.boolean(),
  'restorePoints.service.enabled': z.boolean(),
  'restorePoints.service.idleHours': z.number().int(),
  'restorePoints.pco.enabled': z.boolean(),
  /** Daily backups: defaults for a server older than the settings. */
  'backup.enabled': z.boolean().default(false),
  'backup.folder': z.string().default(''),
  'backup.time': z.string().default('03:00'),
  'backup.keep': z.number().int().default(14),
  /** Network MIDI (RTP-MIDI): defaults for a server older than the setting. */
  'midi.network.enabled': z.boolean().default(false),
  'midi.network.port': z.number().int().default(5004),
  'midi.network.name': z.string().default('Beacon'),
  'midi.network.allowed': z.array(networkMidiPeerSchema).default([]),
  showLock: z.boolean(),
  showLockedBy: showLockInfoSchema.nullable(),
  currentShowId: showIdSchema.nullable(),
  outputs: outputConfigSchema,
  /** DMX input sources (`input.*` commands). */
  inputs: z.array(inputSourceSchema).default([]),
  /** MIDI devices dismissed from the "console waiting to be set up" alert. */
  'surfaces.ignoredPorts': z.array(ignoredConsoleSchema).default([]),
  backupState: backupStateSchema.nullable().default(null),
});
export type ServerSettings = z.infer<typeof settingsSchema>;
export type SettingsPatch = Partial<
  Pick<
    ServerSettings,
    | 'network.host'
    | 'network.port'
    | 'network.https'
    | 'security.adminPinLength'
    | 'startup.mode'
    | 'venue.createHouseLook'
    | 'playback.backTimeSec'
    | 'playback.backFromFirst'
    | 'presets.unlink'
    | 'playback.snapAt'
    | 'playback.restoreHouseReleaseSec'
    | 'playback.confirmReleaseAll'
    | 'playback.confirmRestoreHouse'
    | 'mcp.enabled'
    | 'mcp.requireReview'
    | 'mcp.rateLimitPerMinute'
    | 'mcp.allowedOrigins'
    | 'autosave.enabled'
    | 'autosave.intervalEnabled'
    | 'autosave.intervalMinutes'
    | 'autosave.onlyIfChanged'
    | 'autosave.changesEnabled'
    | 'autosave.changes'
    | 'autosave.keep'
    | 'restorePoints.showLock.enabled'
    | 'restorePoints.showLock.onlyIfChanged'
    | 'restorePoints.service.enabled'
    | 'restorePoints.service.idleHours'
    | 'restorePoints.pco.enabled'
    | 'backup.enabled'
    | 'backup.folder'
    | 'backup.time'
    | 'backup.keep'
    | 'midi.network.enabled'
    | 'midi.network.port'
    | 'midi.network.name'
    | 'midi.network.allowed'
  >
>;

export const serverStatusSchema = z.object({
  showLocked: z.boolean(),
  showLock: showLockStateSchema,
  currentShowId: showIdSchema.nullable(),
  serverTime: z.string(),
  engine: z.record(z.string(), z.unknown()),
});
export type ServerStatus = z.infer<typeof serverStatusSchema>;

export const networkInterfaceSchema = z.object({
  name: z.string(),
  address: z.string(),
  netmask: z.string(),
  broadcast: z.string(),
  cidr: z.number().int(),
  mac: z.string(),
  internal: z.boolean(),
});
export type NetworkInterface = z.infer<typeof networkInterfaceSchema>;

export const artNetNodeSchema = z.object({
  ip: z.string(),
  sourceAddress: z.string(),
  port: z.number().int(),
  shortName: z.string(),
  longName: z.string(),
  nodeReport: z.string(),
  oem: z.number().int(),
  estaManufacturer: z.number().int(),
  versionInfo: z.number().int(),
  netSwitch: z.number().int(),
  subSwitch: z.number().int(),
  numPorts: z.number().int(),
  outputPortAddresses: z.array(z.number().int()),
  inputPortAddresses: z.array(z.number().int()),
  mac: z.string(),
  bindIndex: z.number().int(),
});
export type ArtNetNode = z.infer<typeof artNetNodeSchema>;

export const meSchema = z.object({
  actor: actorSchema,
  user: userSchema.nullable(),
  token: apiTokenSchema.nullable(),
});
export type Me = z.infer<typeof meSchema>;

/** Filters of `GET /audit` (Admins). Times are ISO timestamps. */
export interface AuditQuery {
  since?: string;
  until?: string;
  /** Older than this audit id: the `nextCursor` of the previous page. */
  before?: string;
  /** Actor id or display name. */
  actor?: string;
  command?: string;
  /** A command category (`playback`, `admin`, ...) or a non-command source (`auth`). */
  category?: string;
  via?: ActorSummary['via'];
  ok?: boolean;
  /** Only what limits did. */
  limits?: AuditLimitFilter;
  limit?: number;
}

/** One page of the audit log, newest first. `nextCursor` is set when more (older) rows may exist. */
export interface AuditPage {
  entries: AuditEntry[];
  nextCursor: string | null;
}

export type LoginInput = { name: string } & ({ pin: string } | { password: string });
export type SetupInput = LoginInput;

interface RequestOptions<S extends z.ZodType | undefined> {
  body?: unknown;
  /** Send these bytes (or text) as the body instead of JSON, e.g. an uploaded fixture file. */
  rawBody?: Blob | ArrayBuffer | Uint8Array | string;
  /** Content type of `rawBody`. Default `application/octet-stream`. */
  contentType?: string;
  query?: Record<string, string | number | boolean | undefined>;
  schema?: S;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Called with the response headers of a successful request (e.g. `X-Next-Cursor`). */
  onHeaders?: (headers: Headers) => void;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Let the request finish when the page that sent it goes away (bodies up to 64 KiB). */
  keepalive?: boolean;
}

/** Options of one command call. */
export interface CommandOptions {
  /**
   * Undoable calls with the same group (1-64 letters, digits, `-`, `_`) within a few seconds
   * become one undo step: one gesture that runs several commands is undone at once.
   */
  undoGroup?: string;
}

type Parsed<S> = S extends z.ZodType ? z.output<S> : undefined;

/** Error for a request that never got an HTTP response (offline, refused, timed out). */
export function networkError(message: string, cause?: unknown): BeaconError {
  return new BeaconError('INTERNAL', message, { details: { network: true }, cause });
}

/** Was this error produced by {@link networkError}? */
export function isNetworkError(error: unknown): boolean {
  return BeaconError.is(error) && error.details?.['network'] === true;
}

function errorFromResponse(response: Response, body: unknown): BeaconError {
  const wrapped = z.object({ error: errorShapeSchema }).safeParse(body);
  if (wrapped.success) {
    const error = BeaconError.fromShape(wrapped.data.error);
    const retryAfter = Number(response.headers.get('retry-after'));
    if (
      error.code === 'RATE_LIMITED' &&
      retryAfter > 0 &&
      error.details?.['retryAfterSec'] == null
    ) {
      return new BeaconError('RATE_LIMITED', error.message, {
        details: { ...error.details, retryAfterSec: retryAfter },
      });
    }
    return error;
  }
  return new BeaconError('INTERNAL', `Unexpected response from server (HTTP ${response.status})`);
}

/**
 * Typed client for the Beacon REST API (SPEC §9). Works in the browser (session cookie) and in
 * Node (API token, or the cookie captured from `login`).
 */
export class BeaconClient implements RawCommandRunner {
  readonly baseUrl: string;
  #token: string | undefined;
  /** Session cookie captured from a `Set-Cookie` header (Node only; browsers keep it hidden). */
  #sessionCookie: string | undefined;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(options: BeaconClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.#token = options.token;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  get token(): string | undefined {
    return this.#token;
  }

  setToken(token: string | undefined): void {
    this.#token = token;
  }

  /**
   * The `Cookie` header value for the current session, when this client captured one (Node).
   * Pass it to a WebSocket implementation that supports headers (such as `ws`).
   */
  get cookieHeader(): string | undefined {
    return this.#sessionCookie;
  }

  // ---- low level ----------------------------------------------------------------------------

  /** Perform a request and parse the JSON response with `schema` (if given). */
  async request<S extends z.ZodType | undefined = undefined>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: RequestOptions<S> = {},
  ): Promise<Parsed<S>> {
    const full = path.startsWith('/api/') ? path : `${API_PREFIX}${path}`;
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) search.set(key, String(value));
    }
    const query = search.size > 0 ? `?${search.toString()}` : '';
    const target = `${this.baseUrl}${full}${query}`;

    const headers: Record<string, string> = { accept: 'application/json', ...options.headers };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    else if (options.rawBody !== undefined) {
      headers['content-type'] = options.contentType ?? 'application/octet-stream';
    }
    if (this.#token) headers['authorization'] = `Bearer ${this.#token}`;
    else if (this.#sessionCookie) headers['cookie'] = this.#sessionCookie;

    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    let response: Response;
    try {
      response = await this.#fetch(target, {
        method,
        headers,
        ...(options.body !== undefined
          ? { body: JSON.stringify(options.body) }
          : options.rawBody !== undefined
            ? { body: options.rawBody as BodyInit }
            : {}),
        signal: controller.signal,
        ...(options.keepalive ? { keepalive: true } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw networkError(
        controller.signal.aborted
          ? 'The server did not respond in time'
          : 'Cannot reach the server',
        error,
      );
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }

    this.#captureCookie(response);
    const text = await response.text();
    let body: unknown;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = undefined;
      }
    }
    if (!response.ok) throw errorFromResponse(response, body);
    options.onHeaders?.(response.headers);
    if (!options.schema) return undefined as Parsed<S>;
    const parsed = options.schema.safeParse(body);
    if (!parsed.success) {
      throw BeaconError.internal(`Unexpected response from ${method} ${path}`, parsed.error);
    }
    return parsed.data as Parsed<S>;
  }

  #captureCookie(response: Response): void {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const cookies = headers.getSetCookie?.() ?? [];
    for (const cookie of cookies) {
      // `beacon_session_https` over HTTPS. Kept with its name, as it is sent back.
      const match = new RegExp(`^(${SESSION_COOKIE}(?:_https)?)=([^;]*)`).exec(cookie);
      if (!match) continue;
      this.#sessionCookie = match[2] ? `${match[1]}=${match[2]}` : undefined;
    }
  }

  // ---- auth ---------------------------------------------------------------------------------

  /** Is HTTPS on, and the fingerprint of the certificate to trust (`GET /tls/ca.crt`). */
  tlsStatus() {
    return this.request('GET', '/tls', { schema: tlsStatusSchema });
  }

  health() {
    return this.request('GET', '/health', {
      schema: z.object({ ok: z.literal(true), version: z.string() }),
    });
  }

  /** Is first-run setup still needed (no Admin exists)? */
  setupStatus() {
    return this.request('GET', '/setup', { schema: z.object({ needsSetup: z.boolean() }) });
  }

  /** Create the first Admin and sign in. Accepted only from the server machine (loopback). */
  async setup(input: SetupInput) {
    const { user } = await this.request('POST', '/setup', {
      body: input,
      schema: z.object({ user: userSchema }),
    });
    return user;
  }

  async login(
    input: LoginInput,
    options: {
      /** The PIN works, but it is shorter than the server now asks of Admins (`min`). */
      onShortPin?: (min: number) => void;
    } = {},
  ) {
    const { user, adminPinLength } = await this.request('POST', '/auth/login', {
      body: input,
      schema: z.object({ user: userSchema, adminPinLength: z.number().optional() }),
    });
    if (adminPinLength !== undefined) options.onShortPin?.(adminPinLength);
    return user;
  }

  /** Change the signed-in user's own PIN or password. Their other sessions end. */
  async changeCredential(input: { current: string } & ({ pin: string } | { password: string })) {
    const { user } = await this.request('PUT', '/auth/credential', {
      body: input,
      schema: z.object({ user: userSchema }),
    });
    return user;
  }

  async logout(): Promise<void> {
    try {
      await this.request('POST', '/auth/logout');
    } finally {
      this.#sessionCookie = undefined;
    }
  }

  me() {
    return this.request('GET', '/auth/me', { schema: meSchema });
  }

  // ---- reads --------------------------------------------------------------------------------

  status() {
    return this.request('GET', '/status', { schema: serverStatusSchema });
  }

  listShows() {
    return this.request('GET', '/shows', { schema: z.array(showSchema) });
  }

  getShow(id: ShowId) {
    return this.request('GET', `/shows/${id}`, { schema: showSchema });
  }

  listVenues() {
    return this.request('GET', '/venues', { schema: z.array(venueSchema) });
  }

  getVenue(id: VenueId) {
    return this.request('GET', `/venues/${id}`, { schema: venueSchema });
  }

  listSnapshots(showId?: ShowId) {
    return this.request('GET', '/snapshots', {
      ...(showId ? { query: { showId } } : {}),
      schema: z.array(snapshotSchema),
    });
  }

  getSettings() {
    return this.request('GET', '/settings', { schema: settingsSchema });
  }

  updateSettings(patch: SettingsPatch) {
    return this.request('PUT', '/settings', { body: patch, schema: settingsSchema });
  }

  /** The settings every signed-in UI respects (confirmations, house-look release time, ...). */
  getUiSettings() {
    return this.request('GET', '/settings/ui', { schema: uiSettingsSchema });
  }

  /** Whether Show Lock is on, who turned it on and when. */
  getShowLock() {
    return this.request('GET', '/show-lock', { schema: showLockStateSchema });
  }

  /** The 512 current DMX values of a universe (`show.view`). */
  getOutputValues(universe: number) {
    return this.request('GET', `/outputs/${universe}/values`, {
      schema: z.object({
        universe: z.number().int(),
        at: z.string(),
        values: z.array(z.number().int().min(0).max(255)).length(512),
      }),
    });
  }

  // ---- administration -----------------------------------------------------------------------

  /** Every user (`users.manage`). */
  listUsers() {
    return this.request('GET', '/users', { schema: z.array(userSchema) });
  }

  /** API token metadata, never the secrets (`integrations.manage`). */
  listTokens() {
    return this.request('GET', '/tokens', { schema: z.array(apiTokenSchema) });
  }

  /** Per-role permission overrides with each role's defaults and effective permissions. */
  getRolePermissions() {
    return this.request('GET', '/roles/permissions', { schema: rolePermissionsSchema });
  }

  /** One page of the audit log (`users.manage`); pass `nextCursor` as `before` for the next. */
  async listAudit(query: AuditQuery = {}): Promise<AuditPage> {
    let nextCursor: string | null = null;
    const entries = await this.request('GET', '/audit', {
      query: {
        since: query.since,
        until: query.until,
        before: query.before,
        actor: query.actor,
        command: query.command,
        category: query.category,
        via: query.via,
        ok: query.ok,
        limits: query.limits,
        limit: query.limit,
      },
      schema: z.array(auditEntrySchema),
      onHeaders: (headers) => {
        nextCursor = headers.get('x-next-cursor');
      },
    });
    return { entries, nextCursor };
  }

  // ---- layouts ------------------------------------------------------------------------------

  /** My layouts (working layout first) and my role's default; `all` lists everything (Admin). */
  listLayouts(options: { all?: boolean } = {}) {
    return this.request('GET', '/layouts', {
      ...(options.all ? { query: { all: 'true' } } : {}),
      schema: z.array(layoutSchema),
    });
  }

  /** The layout published for a role (default: mine); rejects with NOT_FOUND when there is none. */
  getDefaultLayout(role?: z.input<typeof roleSchema>) {
    return this.request('GET', '/layouts/default', {
      ...(role ? { query: { role } } : {}),
      schema: layoutSchema,
    });
  }

  /**
   * Save (create or replace) the caller's working layout. `computerId` keeps one working layout
   * per computer, so two computers signed in as the same user do not overwrite each other.
   */
  saveCurrentLayout(
    payload: Layout['payload'],
    computerId?: string,
    options: { keepalive?: boolean } = {},
  ) {
    return this.request('POST', '/layouts', {
      ...options,
      body: { current: true, payload, ...(computerId ? { computerId } : {}) },
      schema: layoutSchema,
    });
  }

  /** Create a shared whole-workspace layout every user can load (CONFLICT when the name is taken). */
  createSharedLayout(name: string, payload: Layout['payload']) {
    return this.request('POST', '/layouts', {
      body: { shared: true, name, payload },
      schema: layoutSchema,
    });
  }

  /** Create a named layout (CONFLICT when the name is taken). */
  createLayout(name: string, payload: Layout['payload']) {
    return this.request('POST', '/layouts', { body: { name, payload }, schema: layoutSchema });
  }

  /** Rename a layout and/or replace its payload. */
  updateLayout(
    id: z.input<typeof layoutIdSchema>,
    change: { name?: string; payload?: Layout['payload'] },
  ) {
    return this.request('PATCH', `/layouts/${id}`, { body: change, schema: layoutSchema });
  }

  deleteLayout(id: z.input<typeof layoutIdSchema>) {
    return this.request('DELETE', `/layouts/${id}`, {
      schema: z.object({ layoutId: layoutIdSchema, deleted: z.literal(true) }),
    });
  }

  /** Publish a copy of a layout as the default of a role (`layout.publish`). */
  publishLayout(
    id: z.input<typeof layoutIdSchema>,
    role: z.input<typeof roleSchema>,
    name?: string,
  ) {
    return this.request('POST', `/layouts/${id}/publish`, {
      body: { role, ...(name ? { name } : {}) },
      schema: layoutSchema,
    });
  }

  /** Remove a role's published default (`layout.publish`). */
  unpublishLayout(role: z.input<typeof roleSchema>) {
    return this.request('DELETE', '/layouts/default', {
      query: { role },
      schema: z.object({ role: z.string(), removed: z.boolean() }),
    });
  }

  // ---- programmer, playback and previews ------------------------------------------------------

  /** The caller's own programmer: selection, values, mode, highlight. */
  getProgrammer() {
    return this.request('GET', '/programmer', { schema: programmerBufferSchema });
  }

  /** The caller's programmer, without touching the output. */
  previewProgrammer(merged: 'none' | 'live' = 'none') {
    return this.request('GET', '/preview/programmer', {
      query: { merged },
      schema: statePreviewSchema,
    });
  }

  /** Active/next cue, progress and master of every cuelist, plus Grand Master and blackout. */
  getPlayback() {
    return this.request('GET', '/playback', { schema: playbackStateSchema });
  }

  /** The latest show compile: version, timing, counts, error and compiler warnings. */
  getProgramDiagnostics() {
    return this.request('GET', '/program/diagnostics', { schema: programDiagnosticsSchema });
  }

  /** The resolved state of a cue without playing it (`merged: 'live'` lays it over the output). */
  getCueState(
    cuelistId: z.input<typeof cuelistIdSchema>,
    cueId: z.input<typeof cueIdSchema>,
    merged: 'none' | 'live' = 'none',
  ) {
    return this.request('GET', `/cuelists/${cuelistId}/cues/${cueId}/state`, {
      query: { merged },
      schema: statePreviewSchema,
    });
  }

  /**
   * Cues of the open show that an AI (MCP) client recorded or changed and nobody has approved
   * or rejected yet, newest first. Approve/reject them with the `cue.approve` / `cue.reject`
   * commands.
   */
  listReviews() {
    return this.request('GET', '/reviews', { schema: reviewListSchema });
  }

  /** The venue's parked values. */
  getParked() {
    return this.request('GET', '/parked', {
      schema: z.object({ venueId: venueIdSchema, parked: fixtureValuesSchema }),
    });
  }

  getOutputs() {
    return this.request('GET', '/outputs', { schema: outputConfigSchema });
  }

  /** Validate, apply live and save an output configuration (`output.configure`). */
  putOutputs(config: OutputConfig) {
    return this.request('PUT', '/outputs', { body: config, schema: outputConfigSchema });
  }

  outputInterfaces() {
    return this.request('GET', '/outputs/interfaces', {
      schema: z.array(networkInterfaceSchema),
    });
  }

  /** Discover Art-Net nodes; takes about `timeoutMs` to answer. */
  outputNodes(options: { timeoutMs?: number; interface?: string } = {}) {
    return this.request('GET', '/outputs/nodes', {
      query: { timeoutMs: options.timeoutMs, interface: options.interface },
      timeoutMs: (options.timeoutMs ?? 1500) + 15_000,
      schema: z.array(artNetNodeSchema),
    });
  }

  /** The Art-Net devices found by continuous discovery, with port assignments and flags. */
  artnetDevices() {
    return this.request('GET', '/outputs/artnet/devices', { schema: artnetSnapshotSchema });
  }

  /** Poll for Art-Net devices now instead of waiting for the next tick. */
  artnetPoll() {
    return this.request('POST', '/outputs/artnet/poll', { schema: artnetSnapshotSchema });
  }

  /** One-click changes of Beacon's Art-Net output configuration. */
  artnetAssign(body: ArtnetAssign) {
    return this.request('POST', '/outputs/artnet/assign', {
      body,
      schema: artnetAssignResultSchema,
    });
  }

  /** Forget a device that is gone for good. */
  artnetForget(deviceId: string) {
    return this.request('DELETE', `/outputs/artnet/devices/${encodeURIComponent(deviceId)}`, {
      schema: artnetSnapshotSchema,
    });
  }

  /** USB DMX serial devices on the server machine (`output.configure`). */
  hardwareSerial() {
    return this.request('GET', '/hardware/serial', { schema: serialDevicesSchema });
  }

  /** Connection state of the Enttec USB outputs. */
  outputStatus() {
    return this.request('GET', '/outputs/status', {
      schema: z.object({ enttec: z.array(enttecOutputStatusSchema) }),
    });
  }

  /** DMX input sources with live status; change them with `input.*` commands. */
  inputs() {
    return this.request('GET', '/inputs', { schema: z.array(inputViewSchema) });
  }

  /** The 512 values an input source delivers (`universe` is the source universe). */
  inputValues(id: string, universe?: number) {
    return this.request('GET', `/inputs/${encodeURIComponent(id)}/values`, {
      query: { universe },
      schema: inputValuesSchema,
    });
  }

  /** RDM lines; `refresh` polls Art-Net nodes again (about a second). */
  rdmLines(options: { refresh?: boolean } = {}) {
    return this.request('GET', '/rdm/lines', {
      query: { refresh: options.refresh ? 'true' : undefined },
      schema: z.array(rdmLineSchema),
    });
  }

  /** The devices found on an RDM line so far. */
  rdmDevices(lineId: string) {
    return this.request('GET', `/rdm/lines/${encodeURIComponent(lineId)}/devices`, {
      schema: z.array(rdmDeviceViewSchema),
    });
  }

  // ---- timecode -----------------------------------------------------------------------------

  /** Timecode sources (the internal generator and MIDI surfaces with `mtcIn`) with their live position. Drive the generator with `timecode.internal.*` commands. */
  timecodeSources() {
    return this.request('GET', '/timecode', { schema: z.array(timecodeSourceStatusSchema) });
  }

  // ---- control surfaces ---------------------------------------------------------------------

  /** Control surfaces with their bindings and live status. Edit with the `surface.*` / `binding.*` commands. */
  listSurfaces() {
    return this.request('GET', '/surfaces', { schema: z.array(surfaceViewSchema) });
  }

  getSurface(id: string) {
    return this.request('GET', `/surfaces/${id}`, { schema: surfaceViewSchema });
  }

  surfaceBindings(id: string) {
    return this.request('GET', `/surfaces/${id}/bindings`, { schema: z.array(bindingSchema) });
  }

  /** MIDI input/output ports and OSC listeners of the server machine. */
  surfacePorts() {
    return this.request('GET', '/surfaces/ports', { schema: surfacePortsSchema });
  }

  /** Built-in hardware templates (controls, LED styles, presets). */
  surfaceTemplates() {
    return this.request('GET', '/surfaces/templates', { schema: z.array(surfaceTemplateSchema) });
  }

  // ---- 3D scene: room model, MVR import, profile pictures (M9) --------------------------------

  /** The venue's 3D scene settings: room model placement, haze and floor (`show.view`). */
  venueScene() {
    return this.request('GET', '/venue/scene', { schema: venueSceneSchema });
  }

  /** Change the scene (`venue.scene.update`); only the given fields change. */
  updateScene(changes: InputFor<'venue.scene.update'>) {
    return this.commandByName('venue.scene.update', changes);
  }

  /**
   * Add the show of a `.beaconshow` file (`GET /shows/{id}/export`) as a new show. `venue:
   * 'existing'` uses the venue it was exported with instead of adding a copy of it.
   */
  importShow(file: Blob | ArrayBuffer | Uint8Array, options: { venue?: 'copy' | 'existing' } = {}) {
    return this.request('POST', '/shows/import', {
      rawBody: file,
      contentType: 'application/x-beaconshow',
      query: { venue: options.venue },
      schema: z.object({ show: showSchema, venue: venueSchema, venueImported: z.boolean() }),
      timeoutMs: 0,
    });
  }

  /** Upload a Vista `.v3s` file; nothing is added until `importVista`. */
  uploadVista(file: Blob | ArrayBuffer | Uint8Array) {
    return this.request('POST', '/shows/vista', {
      rawBody: file,
      contentType: 'application/x-vista-show',
      schema: vistaFileSchema,
      timeoutMs: 0,
    });
  }

  /** What these choices would import, and why they cannot yet. */
  checkVista(source: string, choices: VistaImportInput) {
    return this.request('POST', `/shows/vista/${source}/check`, {
      body: choices,
      schema: vistaReportSchema,
      timeoutMs: 0,
    });
  }

  /** Add the venue and show of an uploaded Vista file. The show is not opened. */
  importVista(source: string, choices: VistaImportInput) {
    return this.request('POST', `/shows/vista/${source}/import`, {
      body: choices,
      schema: vistaImportResultSchema,
      timeoutMs: 0,
    });
  }

  /** What another show on this server holds that `show.importParts` can bring into the open one. */
  showParts(showId: string) {
    return this.request('GET', `/shows/${showId}/parts`, { schema: showPartsSchema });
  }

  /** The same for a `.beaconshow` file; nothing is added until `show.importParts` runs. */
  uploadShowParts(file: Blob | ArrayBuffer | Uint8Array) {
    return this.request('POST', '/shows/parts', {
      rawBody: file,
      contentType: 'application/x-beaconshow',
      schema: showPartsSchema,
      timeoutMs: 0,
    });
  }

  /**
   * Upload the room model (a GLB, or a glTF with embedded buffers) and make it the venue's room
   * model. `name` is the display name (usually the file name). Pass `units` / `upAxis` when the
   * file is not in meters / y-up. The content type is taken from `options.contentType`, else
   * from the extension of `name`, else from the file's first bytes.
   */
  uploadRoomModel(
    file: Blob | ArrayBuffer | Uint8Array,
    name: string,
    options: {
      units?: SceneUnit;
      upAxis?: 'y' | 'z';
      contentType?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    return this.request('POST', '/venue/scene/model', {
      rawBody: file,
      contentType: options.contentType ?? modelContentType(file, name),
      query: { name, units: options.units, upAxis: options.upAxis },
      schema: z.object({ scene: venueSceneSchema, model: storedModelSchema }),
      timeoutMs: 0,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  /** Remove the room model (`venue.scene.removeModel`). */
  removeRoomModel() {
    return this.commandByName('venue.scene.removeModel', {});
  }

  /**
   * Where a stored room model can be downloaded (`GET /venue/scene/model/{modelId}`): a URL for
   * a glTF loader. It is same-origin in the browser and carries the session cookie; from Node
   * add the `Authorization` header yourself.
   */
  roomModelUrl(modelId: string): string {
    return `${this.baseUrl}${API_PREFIX}/venue/scene/model/${encodeURIComponent(modelId)}`;
  }

  /**
   * Upload an MVR file. Returns the `uploadId` to pass to `venue.importMvr` and a preview with
   * the default options (nothing is changed yet).
   */
  uploadMvr(file: Blob | ArrayBuffer | Uint8Array, name?: string, signal?: AbortSignal) {
    return this.request('POST', '/venue/import/mvr', {
      rawBody: file,
      contentType: 'application/x-mvr',
      query: { name },
      schema: mvrUploadSchema,
      timeoutMs: 0,
      ...(signal ? { signal } : {}),
    });
  }

  /** Run `venue.importMvr` for an uploaded file (see {@link uploadMvr}); `dryRun` previews. */
  importMvr(input: InputFor<'venue.importMvr'>) {
    return this.commandByName('venue.importMvr', input);
  }

  /**
   * Where a picture stored with a profile (a gobo image, `WheelSlot.image`) can be downloaded:
   * `GET /profiles/{profileId}/resources/{name}`. Same-origin / cookie notes as
   * {@link roomModelUrl}.
   */
  profileResourceUrl(profileId: string, name: string): string {
    return `${this.baseUrl}${API_PREFIX}/profiles/${encodeURIComponent(profileId)}/resources/${encodeURIComponent(name)}`;
  }

  // ---- Planning Center ----------------------------------------------------------------------

  /** Connection status (`configured`, `appId`, `lastTest`); never the secret. Connect with `pco.configure`. */
  pcoStatus() {
    return this.request('GET', '/integrations/pco', { schema: pcoStatusSchema });
  }

  pcoServiceTypes() {
    return this.request('GET', '/integrations/pco/service-types', {
      schema: z.array(pcoServiceTypeSchema),
    });
  }

  /** Upcoming plans (default) or the most recent ones of a service type. */
  pcoPlans(serviceTypeId: string, options: { future?: boolean; limit?: number } = {}) {
    return this.request('GET', `/integrations/pco/service-types/${serviceTypeId}/plans`, {
      query: { future: options.future, limit: options.limit },
      schema: z.array(pcoPlanSummarySchema),
    });
  }

  /** The items of a plan, normalized. Import them with `pco.importPlan`. */
  pcoPlanItems(serviceTypeId: string, planId: string) {
    return this.request('GET', `/integrations/pco/plans/${planId}/items`, {
      query: { serviceTypeId },
      schema: z.array(pcoPlanItemSchema),
    });
  }

  // ---- ProPresenter -------------------------------------------------------------------------

  /** ProPresenter connections with their live status. Edit with the `propresenter.*` commands. */
  listProPresenter() {
    return this.request('GET', '/integrations/propresenter', {
      schema: z.array(proPresenterConnectionViewSchema),
    });
  }

  /** The open show's ProPresenter trigger rules, in evaluation order. Edit with `propresenterTrigger.*`. */
  proPresenterTriggers() {
    return this.request('GET', '/integrations/propresenter/triggers', {
      schema: z.array(proPresenterTriggerSchema),
    });
  }

  /** The presentation active on a connection, with its slides (index, label, group, text). */
  proPresenterPresentation(connectionId: string) {
    return this.request('GET', `/integrations/propresenter/${connectionId}/presentation`, {
      schema: proPresenterPresentationViewSchema,
    });
  }

  /** The command registry as the server sees it (`GET /commands`). */
  listCommands() {
    return this.request('GET', '/commands', { schema: z.array(commandDescriptorSchema) });
  }

  // ---- commands -----------------------------------------------------------------------------

  rawCommand(name: string, input: unknown = {}, options: CommandOptions = {}): Promise<unknown> {
    return this.request('POST', `/commands/${encodeURIComponent(name)}`, {
      body: input ?? {},
      schema: z.unknown(),
      ...(options.undoGroup ? { headers: { 'x-beacon-undo-group': options.undoGroup } } : {}),
    });
  }

  /**
   * Run a command from its core definition. Input and output types come from the definition's
   * zod schemas; the output is validated against it.
   */
  async command<D extends AnyCommandDefinition>(
    def: D,
    input: CommandRawInput<D>,
    options: CommandOptions = {},
  ): Promise<CommandOutput<D>> {
    return parseOutput(def, await this.rawCommand(def.name, input, options));
  }

  /** Like {@link command}, looking the definition up by name (`'show.create'`). */
  async commandByName<N extends CommandName>(name: N, input: InputFor<N>): Promise<OutputFor<N>> {
    const def = getCommandDefinition(name);
    if (!def) throw BeaconError.notFound(`Unknown command "${name}"`);
    return parseOutput(def, await this.rawCommand(name, input)) as OutputFor<N>;
  }

  // ---- websocket ----------------------------------------------------------------------------

  /**
   * Create a (not yet connected) WebSocket client that shares this client's credentials. Call
   * `connect()` on it. When the socket cannot connect it asks `me()` whether the session is
   * still valid so the UI learns about an expired login (browsers hide the HTTP 401).
   */
  createSocket(options: Partial<BeaconSocketOptions> = {}): BeaconSocket {
    const cookie = this.cookieHeader;
    return new BeaconSocket({
      baseUrl: this.baseUrl,
      ...(this.#token ? { token: this.#token } : {}),
      ...(cookie ? { cookie } : {}),
      checkAuth: async () => {
        try {
          await this.me();
          return true;
        } catch (error) {
          return !(BeaconError.is(error) && error.code === 'UNAUTHORIZED');
        }
      },
      ...options,
    });
  }
}
