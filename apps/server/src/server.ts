import { join } from 'node:path';
import { BeaconError, summarizeActor } from '@beacon/core';
import type { CommandRegistry, JsonValue } from '@beacon/core';
import fastifyCookie from '@fastify/cookie';
import fastifyWebsocket from '@fastify/websocket';
import { discoverArtNetNodes, listIPv4Interfaces } from '@beacon/protocols';
import type { ArtnetRdmOptions, ArtnetRdmSocket, RdmControllerOptions } from '@beacon/protocols';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyServerFactory } from 'fastify';
import type { Server as HttpServer } from 'node:http';
import { AuthService } from './auth/auth-service.js';
import type { AuthOptions } from './auth/auth-service.js';
import { Catalog } from './catalog/catalog.js';
import { recordAudit } from './commands/audit.js';
import { createRegistry, missingDefinitions } from './commands/handlers.js';
import { autoSaveMiddleware } from './commands/auto-save-middleware.js';
import { auditMiddleware, changesMiddleware, rateLimitMiddleware } from './commands/middleware.js';
import { UndoService } from './undo/undo-service.js';
import { undoMiddleware } from './undo/middleware.js';
import type { RateLimitOptions } from './commands/rate-limit.js';
import type { EngineFacade } from './engine/facade.js';
import { FakeEngine } from './engine/fake-engine.js';
import { ArtnetDeviceService } from './hardware/artnet-devices.js';
import { ArtnetHub } from './hardware/artnet-hub.js';
import { InputService } from './hardware/inputs.js';
import { RdmService } from './hardware/rdm-service.js';
import { listSerialDevices } from './hardware/serial.js';
import type { SerialLister } from './hardware/serial.js';
import { simulatedProfiles } from './hardware/sim-rdm.js';
import { AutoSaveService } from './catalog/auto-save.js';
import { RestorePointService } from './catalog/restore-points.js';
import { PcoService } from './integrations/pco/pco-service.js';
import type { PcoServiceOptions } from './integrations/pco/pco-service.js';
import { pcoRoutes } from './integrations/pco/routes.js';
import { LibraryService } from './library/library-service.js';
import { ChangeEmitter, EventBus } from './events/bus.js';
import { registerMcp } from './mcp/gateway.js';
import type { McpGateway, McpGatewayOptions } from './mcp/gateway.js';
import { PlaybackService } from './playback/playback-service.js';
import { ResumeStore } from './playback/resume-store.js';
import { ProgramService } from './playback/program-service.js';
import { LimitsService } from './limits/limits-service.js';
import { limitsMiddleware } from './limits/middleware.js';
import { ProgrammerService } from './playback/programmer-service.js';
import { credentialsFromRequest, registerAuthHook } from './http/auth-hook.js';
import type { RouteDeps } from './http/deps.js';
import { registerErrorHandling } from './http/errors.js';
import { cuelistActionRoutes } from './http/routes-cuelist-actions.js';
import { adminRoutes } from './http/routes-admin.js';
import { layoutRoutes } from './http/routes-layouts.js';
import { authRoutes } from './http/routes-auth.js';
import { commandRoutes, docsHtml } from './http/routes-commands.js';
import { libraryRoutes, registerLibraryBodyParsers } from './http/routes-library.js';
import { hardwareRoutes } from './http/routes-hardware.js';
import { outputRoutes } from './http/routes-outputs.js';
import { planRoutes, registerImageBodies } from './http/routes-plan.js';
import { roomRoutes } from './http/routes-room.js';
import { registerSceneBodies, sceneRoutes } from './http/routes-scene.js';
import { limitRoutes } from './http/routes-limits.js';
import { playbackRoutes } from './http/routes-playback.js';
import { programRoutes } from './http/routes-program.js';
import { registerShowBodies, resourceRoutes } from './http/routes-resources.js';
import { registerVistaBodies, vistaRoutes } from './http/routes-vista.js';
import { rigRoutes } from './http/routes-rig.js';
import { surfaceRoutes } from './http/routes-surfaces.js';
import { openProgramReader } from './commands/program-support.js';
import { BackupService } from './backup/backup-service.js';
import { pruneUpgradeCopies } from './db/prune-upgrade-copies.js';
import { backupRoutes } from './http/routes-backup.js';
import { appRoutes, appsMiddleware } from './integrations/apps/apps-commands.js';
import { announceCuelistChanges } from './events/cuelists-changed.js';
import { AppsService } from './integrations/apps/apps-service.js';
import { ProPresenterManager } from './integrations/propresenter/manager.js';
import type { ProPresenterManagerOptions } from './integrations/propresenter/manager.js';
import { propresenterRoutes } from './integrations/propresenter/routes.js';
import { timecodeRoutes } from './http/routes-timecode.js';
import { DOCS_PATH, registerSecurityHeaders } from './http/security-headers.js';
import { registerStaticWeb, resolveWebDir } from './http/static-web.js';
import { API_PREFIX, decorateRequests, isSameOrigin, mountRoutes } from './http/route.js';
import type { RouteDef } from './http/route.js';
import { createContext } from './services.js';
import type { NetworkServices, ServerContext, Services } from './services.js';
import { SecretBox } from './system/secret-box.js';
import { SystemDb } from './system/system-db.js';
import { registerHttpsOnly, tlsRoutes } from './http/routes-tls.js';
import { SharedPort } from './tls/shared-port.js';
import { TlsService } from './tls/tls-service.js';
import { ImportWorker } from './import-worker/import-worker.js';
import { createUploads } from './uploads.js';
import { RealMidiDriver } from './surfaces/real-midi-driver.js';
import { NetworkMidiService, withNetworkMidi } from './surfaces/network-midi-driver.js';
import { SurfaceManager } from './surfaces/surface-manager.js';
import { TimecodeService } from './timecode/timecode-service.js';
import type { TimecodeServiceOptions } from './timecode/timecode-service.js';
import type { SurfaceManagerOptions } from './surfaces/surface-manager.js';
import type { MidiDriver } from './surfaces/midi-driver.js';
import { ENGINE_EVENTS_TOPIC, WsHub } from './ws/hub.js';
import type { WsHubOptions } from './ws/hub.js';

import { SERVER_VERSION } from './version.js';

export { SERVER_VERSION };

export const DEFAULT_MAX_MODEL_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_MVR_BYTES = 100 * 1024 * 1024;

function bytesFromEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export interface ServerOptions {
  /** Where `system.sqlite`, `venues/`, `shows/`, `snapshots/` and `backups/` live. */
  dataDir: string;
  /**
   * Bind address for {@link BeaconServer.listen}. Defaults to the persisted `network.host`
   * setting, which itself defaults to `127.0.0.1` (LAN access is an explicit Admin choice).
   */
  host?: string;
  /** Port for `listen()`. Defaults to the `network.port` setting, default 8080. 0 = any free port. */
  port?: number;
  /**
   * Files of a certificate of your own (PEM); turns HTTPS on. Default: `BEACON_TLS_CERT` and
   * `BEACON_TLS_KEY`. Without one the `network.https` setting decides.
   */
  tls?: { cert: string; key: string };
  /** pino level (`silent` in tests). Default `info`. */
  logLevel?: string;
  /**
   * The DMX engine. Defaults to an in-memory {@link FakeEngine}; `beacon-server` passes a
   * `RealEngine`. The server owns its lifecycle: it calls `engine.start(outputs)` when the
   * server is ready and `engine.stop()` when it closes.
   */
  engine?: EngineFacade;
  /** Host network access (interface list, Art-Net discovery). Default: the real network. */
  network?: NetworkServices;
  /** Clock seam for tests. */
  now?: () => number;
  auth?: AuthOptions;
  /** Per-token command rate limit; `false` disables. Default: burst 100, 50 per second. */
  rateLimit?: RateLimitOptions | false;
  ws?: WsHubOptions;
  /** Debounce of the show -> engine program compile (see `ProgramService`). */
  program?: { debounceMs?: number; maxWaitMs?: number };
  /**
   * Directory with the built web UI to serve (`index.html` plus assets). Default: the
   * monorepo's `apps/web/dist` or `BEACON_WEB_DIR`, if built; `false` serves no UI.
   */
  web?: string | false;
  /**
   * Directory with the bundled fixture library (an `ofl/` folder with `index.json`). Default:
   * `BEACON_LIBRARY_DIR`, else the monorepo's `packages/fixtures/library` if present; `false`
   * disables the bundled library (the user library still works).
   */
  libraryDir?: string | false;
  /** MCP server tuning (tests). */
  mcp?: Omit<McpGatewayOptions, 'version'>;
  /**
   * Largest room model (glTF/GLB) upload in bytes. Default: `BEACON_MAX_MODEL_BYTES`, else
   * 50 MB.
   */
  maxModelBytes?: number;
  /** Largest MVR upload in bytes. Default: `BEACON_MAX_MVR_BYTES`, else 100 MB. */
  maxMvrBytes?: number;
  /**
   * Planning Center Services (SPEC §12.2). Tests point `baseUrl` at a local mock and inject
   * `fetch` / `sleep`; the default is the real API (or `BEACON_PCO_BASE_URL`).
   */
  pco?: Pick<
    PcoServiceOptions,
    'baseUrl' | 'fetch' | 'timeoutMs' | 'maxRetries' | 'maxRetryDelayMs' | 'sleep'
  >;
  /** USB DMX, DMX input and RDM (SPEC §8.2, §8.3). Everything is optional; tests inject seams. */
  hardware?: HardwareOptions;
  /**
   * Control surfaces. `midiDriver` replaces the real MIDI driver (tests pass a `FakeMidiDriver`;
   * `beacon-server` passes one when `BEACON_FAKE_MIDI` is set). `manager` tunes timings (tests).
   */
  /** Timecode service tuning (tests): fake monotonic clock, poll and dropout timings. */
  timecode?: Pick<
    TimecodeServiceOptions,
    'monotonicNow' | 'pollMs' | 'dropoutMs' | 'publishIntervalMs'
  >;
  surfaces?: {
    midiDriver?: MidiDriver;
    /** Interface OSC surfaces bind to. Default: loopback while the server is loopback-only. */
    oscBindHost?: string;
    manager?: Pick<
      SurfaceManagerOptions,
      | 'learnTimeoutMs'
      | 'feedbackIntervalMs'
      | 'feedbackRefreshMs'
      | 'activityIntervalMs'
      | 'retryMs'
      | 'monotonicNow'
    >;
  };
  /** ProPresenter link timing (tests shorten the polling interval and the reconnect backoff). */
  propresenter?: { timing?: ProPresenterManagerOptions['timing'] };
}

export interface HardwareOptions {
  /** Serial port listing (default: the real ports). */
  serial?: SerialLister;
  /**
   * Run a simulated RDM line on universe 1 with this many devices (0 = off). Default: the
   * `BEACON_SIM_RDM` environment variable.
   */
  simulatedRdm?: number;
  /** Art-Net receive port shared by input and RDM (default 6454). */
  artnetPort?: number;
  /** Art-Net socket factory (tests use a fake UDP network). */
  artnetSocket?: () => ArtnetRdmSocket;
  /** sACN input port (default 5568) and NIC (default: all). */
  sacn?: { port?: number; interfaceAddress?: string };
  /** RDM controller tuning (retries, timeouts). */
  rdmController?: RdmControllerOptions;
  /** Art-Net RDM tuning (timeouts). */
  artnetRdm?: ArtnetRdmOptions;
  /** Art-Net device discovery timing (tests shorten the poll interval). */
  artnetDevices?: {
    pollIntervalMs?: number;
    offlineAfterMissedPolls?: number;
    settleMs?: number;
    nodePort?: number;
  };
  /** How long an ArtPoll result is reused (ms) and how long it listens (ms). */
  nodePollTtlMs?: number;
  nodePollTimeoutMs?: number;
}

/** `BEACON_SIM_RDM=<n>`: a positive integer, else off. */
function simulatedRdmFromEnv(): number {
  const n = Number(process.env['BEACON_SIM_RDM']);
  return Number.isInteger(n) && n > 0 && n <= 64 ? n : 0;
}

export interface BeaconServer {
  app: FastifyInstance;
  services: Services;
  registry: CommandRegistry<ServerContext>;
  hub: WsHub;
  /** The MCP server mounted at `/mcp` (SPEC §11). */
  mcp: McpGateway;
  /** Start listening; resolves to the base URL. Not needed for `app.inject` tests. */
  listen(): Promise<string>;
  close(): Promise<void>;
}

/** Strip `?token=` from logged URLs. */
function redactUrl(url: string | undefined): string | undefined {
  return url?.replace(/([?&]token=)[^&]*/gi, '$1[redacted]');
}

/** How often the HTTPS certificate is compared with this computer's addresses. */
const TLS_CHECK_MS = 60_000;

interface TlsState {
  port?: SharedPort;
  service?: TlsService;
  error?: string;
}

/**
 * Prepare HTTPS when it is on: by the setting, or because a certificate was given. When that
 * fails the server still starts, over HTTP: the lights matter more.
 */
function startTls(options: ServerOptions, wanted: boolean, network: NetworkServices): TlsState {
  const { BEACON_TLS_CERT: cert, BEACON_TLS_KEY: key } = process.env;
  const own = options.tls ?? (cert && key ? { cert, key } : undefined);
  if (!wanted && !own) return {};
  try {
    const service = new TlsService({
      dataDir: options.dataDir,
      addresses: () => network.listInterfaces().map((nic) => nic.address),
      own,
      ...(options.now ? { now: options.now } : {}),
    });
    const material = service.refresh();
    return material ? { service, port: new SharedPort(material) } : {};
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Build the server: databases, registry, REST routes, WebSocket and docs. Nothing listens until
 * {@link BeaconServer.listen}, so tests can use `app.inject()` or listen on port 0.
 */
export function createServer(options: ServerOptions): BeaconServer {
  const now = options.now ?? Date.now;
  const system = new SystemDb(options.dataDir, now);
  const network = options.network ?? { listInterfaces: listIPv4Interfaces, discoverArtNetNodes };
  const tls = startTls(options, system.settings.get('network.https'), network);

  const { port: sharedPort } = tls;
  const serverFactory: FastifyServerFactory<HttpServer> | undefined =
    sharedPort && ((handler, timeouts) => sharedPort.createServer(handler, timeouts));

  const app: FastifyInstance = Fastify<HttpServer>({
    logger: {
      level: options.logLevel ?? 'info',
      serializers: {
        req(request: {
          method?: string;
          url?: string;
          host?: string;
          socket?: { remoteAddress?: string };
        }) {
          return {
            method: request.method,
            url: redactUrl(request.url),
            host: request.host,
            remoteAddress: request.socket?.remoteAddress,
          };
        },
      },
    },
    // Never trust X-Forwarded-For: the loopback-only setup check relies on the TCP peer.
    trustProxy: false,
    ...(serverFactory ? { serverFactory } : {}),
  });
  if (system.unprotected.length > 0) {
    app.log.warn(
      `Other accounts on this computer may be able to open Beacon's data: ${system.unprotected.join(', ')}. ` +
        'Use a folder that belongs to the account Beacon runs as.',
    );
  }
  if (tls.error) app.log.error(`HTTPS is off: ${tls.error}`);
  if (tls.port) registerHttpsOnly(app);

  const maxModelBytes =
    options.maxModelBytes ?? bytesFromEnv('BEACON_MAX_MODEL_BYTES', DEFAULT_MAX_MODEL_BYTES);
  const maxMvrBytes =
    options.maxMvrBytes ?? bytesFromEnv('BEACON_MAX_MVR_BYTES', DEFAULT_MAX_MVR_BYTES);
  const catalog = new Catalog(options.dataDir, now, (error, id) => {
    app.log.error({ err: error, id }, 'skipping unreadable venue/show file');
  });
  const currentShow = system.settings.currentShowId;
  if (currentShow && !catalog.shows.exists(currentShow)) system.settings.set('currentShowId', null);

  const bus = new EventBus((error) => app.log.error({ err: error }, 'event listener failed'));
  const engineFacade = options.engine ?? new FakeEngine();
  const live = { grandMaster: 1, blackout: false };
  const program = new ProgramService({
    engine: engineFacade,
    catalog,
    settings: system.settings,
    bus,
    logger: app.log,
    now,
    ...options.program,
  });
  const hardware = options.hardware ?? {};
  const simulated = hardware.simulatedRdm ?? simulatedRdmFromEnv();
  const library = new LibraryService({
    dataDir: options.dataDir,
    ...(options.libraryDir !== undefined ? { libraryDir: options.libraryDir } : {}),
    ...(simulated > 0
      ? {
          extraProfiles: simulatedProfiles().map((profile) => ({
            key: `sim/${profile.rdm?.modelId ?? 0}`,
            profile,
          })),
        }
      : {}),
  });
  const artnetHub = new ArtnetHub({
    ...(hardware.artnetPort !== undefined ? { port: hardware.artnetPort } : {}),
    ...(hardware.artnetSocket ? { createSocket: hardware.artnetSocket } : {}),
  });
  const changes = new ChangeEmitter(bus, now);
  const inputs = new InputService({
    engine: engineFacade,
    settings: system.settings,
    changes,
    artnet: artnetHub,
    logger: app.log,
    now,
    ...(hardware.sacn ? { sacn: hardware.sacn } : {}),
  });
  const rdm = new RdmService({
    engine: engineFacade,
    settings: system.settings,
    catalog,
    library,
    network,
    artnet: artnetHub,
    bus,
    logger: app.log,
    simulated,
    ...(hardware.rdmController ? { controller: hardware.rdmController } : {}),
    ...(hardware.artnetRdm ? { artnetRdm: hardware.artnetRdm } : {}),
    ...(hardware.nodePollTtlMs !== undefined ? { nodePollTtlMs: hardware.nodePollTtlMs } : {}),
    ...(hardware.nodePollTimeoutMs !== undefined
      ? { nodePollTimeoutMs: hardware.nodePollTimeoutMs }
      : {}),
    now,
  });
  const artnetDevices = new ArtnetDeviceService({
    hub: artnetHub,
    engine: engineFacade,
    settings: system.settings,
    overrides: system.artnetOverrides,
    mapped: system.artnetMapped,
    aliases: system.artnetAliases,
    network,
    bus,
    logger: app.log,
    now,
    ...hardware.artnetDevices,
  });
  const auth = new AuthService(system, { now, ...options.auth });
  const limits = new LimitsService({ catalog, settings: system.settings, bus });
  const programmer = new ProgrammerService({ engine: engineFacade, program, bus, limits });
  const playback = new PlaybackService({
    engine: engineFacade,
    program,
    bus,
    live,
    catalog,
    resume: new ResumeStore({
      dataDir: options.dataDir,
      now,
      log: (message, error) => app.log.warn({ err: error }, message),
    }),
    now,
  });
  // Network MIDI (RTP-MIDI) peers join the machine's MIDI ports (SPEC §12.1).
  const networkMidi = new NetworkMidiService();
  const midiDriver = withNetworkMidi(
    options.surfaces?.midiDriver ?? new RealMidiDriver(),
    networkMidi,
  );
  // OSC and Network MIDI listen on the LAN only while the server itself does.
  const surfaceBindHost = (): string => {
    if (options.surfaces?.oscBindHost) return options.surfaces.oscBindHost;
    const host = options.host ?? system.settings.get('network.host');
    return ['127.0.0.1', 'localhost', '::1'].includes(host) ? '127.0.0.1' : '0.0.0.0';
  };
  const configureNetworkMidi = (): Promise<void> =>
    networkMidi.configure({
      enabled: system.settings.get('midi.network.enabled'),
      port: system.settings.get('midi.network.port'),
      name: system.settings.get('midi.network.name'),
      allowed: system.settings.get('midi.network.allowed'),
      bindHost: surfaceBindHost(),
    });
  const timecode = new TimecodeService({
    system,
    bus,
    program,
    playback,
    run: (actor, name, input) => registry.run(name, input, createContext(services, actor)),
    now,
    logger: app.log,
    ...options.timecode,
  });
  const surfaces = new SurfaceManager({
    system,
    bus,
    program,
    playback,
    programmer,
    live,
    network,
    permissionsForRole: (role) => auth.permissionsForRole(role),
    // Surfaces run commands through the registry like every other caller (late-bound: the
    // registry is created below and needs the services).
    run: (actor, name, input) => registry.run(name, input, createContext(services, actor)),
    driver: midiDriver,
    now,
    logger: app.log,
    timecode,
    oscBindHost: surfaceBindHost,
    networkMidi,
    ...options.surfaces?.manager,
    // MTC arrival times share the timecode service's clock (a fake one in tests).
    ...(options.surfaces?.manager?.monotonicNow === undefined && options.timecode?.monotonicNow
      ? { monotonicNow: options.timecode.monotonicNow }
      : {}),
  });
  const propresenter = new ProPresenterManager({
    system,
    catalog,
    bus,
    program,
    permissionsForRole: (role) => auth.permissionsForRole(role),
    // Late-bound like the surfaces: the registry is created below and needs the services.
    run: (actor, name, input) => registry.run(name, input, createContext(services, actor)),
    now,
    logger: app.log,
    ...(options.propresenter?.timing ? { timing: options.propresenter.timing } : {}),
  });
  const services: Services = {
    dataDir: options.dataDir,
    system,
    catalog,
    restorePoints: new RestorePointService({
      catalog,
      currentShowId: () => system.settings.currentShowId,
      now,
      logger: app.log,
      settings: () => ({
        'restorePoints.showLock.enabled': system.settings.get('restorePoints.showLock.enabled'),
        'restorePoints.showLock.onlyIfChanged': system.settings.get(
          'restorePoints.showLock.onlyIfChanged',
        ),
        'restorePoints.service.enabled': system.settings.get('restorePoints.service.enabled'),
        'restorePoints.service.idleHours': system.settings.get('restorePoints.service.idleHours'),
        'restorePoints.pco.enabled': system.settings.get('restorePoints.pco.enabled'),
      }),
      hasChanges: () => services.autoSave.changes > 0,
    }),
    autoSave: new AutoSaveService({
      catalog,
      currentShowId: () => system.settings.currentShowId,
      readSettings: () => system.settings.all(),
      now,
      logger: app.log,
    }),
    backups: new BackupService({
      dataDir: options.dataDir,
      system,
      catalog,
      now,
      logger: app.log,
    }),
    auth,
    engine: engineFacade,
    network,
    bus,
    changes,
    undo: new UndoService({
      now,
      resolveDb: (scope, id) =>
        scope === 'system'
          ? system.db
          : scope === 'venue'
            ? catalog.venues.handle(id)
            : catalog.shows.handle(id),
    }),
    live,
    program,
    limits,
    programmer,
    playback,
    library,
    inputs,
    rdm,
    artnetDevices,
    serial: hardware.serial ?? (() => listSerialDevices()),
    surfaces,
    pco: new PcoService({
      db: system.db,
      secrets: new SecretBox(options.dataDir),
      logger: app.log,
      now,
      ...options.pco,
    }),
    propresenter,
    apps: new AppsService({
      db: system.db,
      tokens: system.tokens,
      bus,
      now,
      cue: (cueId) => {
        const { program: reader } = openProgramReader(services);
        const cue = reader.cue(cueId);
        const list = cue && reader.cuelist(cue.cuelistId);
        return cue && { cue, macrosOnDirect: list?.macrosOnDirect ?? false };
      },
      cueMacros: () => catalog.shows.cueMacros(),
    }),
    timecode,
    uploads: createUploads(now),
    importer: new ImportWorker(),
    https: {
      status: () => ({
        active: tls.port !== undefined,
        ownCertificate: tls.port !== undefined && tls.service?.own === true,
        fingerprint: tls.service?.authority()?.fingerprint ?? null,
        error: tls.error ?? null,
      }),
      authorityPem: () => tls.service?.authority()?.pem ?? null,
    },
    maxModelBytes,
    logger: app.log,
    now,
  };

  // Snapshots Beacon takes by itself (Auto-save, restore points) are announced like the ones a
  // command makes, so an open Shows panel lists them without a refresh. Manual snapshots and the
  // safety copy before a restore are announced by their own commands.
  catalog.snapshots.onCreated((snapshot) => {
    if (snapshot.kind !== 'auto' || snapshot.reason === 'restore') return;
    changes.emit({
      entity: 'snapshot',
      op: 'create',
      ids: [snapshot.id],
      showId: snapshot.showId,
      patch: [{ op: 'add', path: '', value: JSON.parse(JSON.stringify(snapshot)) as JsonValue }],
      actor: { kind: 'system', id: 'auto-save', displayName: 'Beacon', via: 'api' },
    });
  });

  const limitsLog = limitsMiddleware();
  const registry = createRegistry({
    onMiddlewareError: (error, middleware) =>
      app.log.error({ err: error, middleware }, 'command middleware failed'),
    // Calls to commands that do not exist never reach the middleware: audit them here.
    onUnknownCommand: (name, rawInput, ctx) => {
      recordAudit(services, {
        actor: summarizeActor(ctx.actor),
        command: name,
        showId: ctx.showId ?? null,
        input: rawInput,
        ok: false,
        errorCode: 'NOT_FOUND',
      });
    },
  });
  registry
    .use(auditMiddleware())
    .use(rateLimitMiddleware(options.rateLimit ?? { capacity: 100, refillPerSec: 50 }))
    .use(appsMiddleware())
    .use(limitsLog)
    .use(undoMiddleware())
    .use(changesMiddleware())
    .use(autoSaveMiddleware());
  const missing = missingDefinitions(registry).map((def) => def.name);
  app.log.debug({ missing }, 'commands without a handler yet');

  const deps: RouteDeps = { services, registry };
  // Input triggers run registry commands as their own surface actor (see `inputActor`).
  inputs.setExecutor((actor, name, input) =>
    registry.execute(name, input, createContext(services, actor)),
  );
  const hub = new WsHub(deps, options.ws);
  services.apps.start();
  announceCuelistChanges(bus, () => system.settings.currentShowId);

  decorateRequests(app);
  registerErrorHandling(app);
  registerLibraryBodyParsers(app);
  void app.register(fastifyCookie);
  registerAuthHook(app, services.auth);
  registerSecurityHeaders(app, resolveWebDir(options.web));

  const routes: RouteDef[] = [];
  routes.push(
    ...authRoutes(deps),
    ...adminRoutes(deps),
    ...tlsRoutes(deps),
    ...backupRoutes(deps),
    ...layoutRoutes(deps),
    ...resourceRoutes(deps),
    ...vistaRoutes(deps),
    ...rigRoutes(deps),
    ...programRoutes(deps),
    ...cuelistActionRoutes(deps),
    ...playbackRoutes(deps),
    ...limitRoutes(deps),
    ...surfaceRoutes(deps),
    ...pcoRoutes(deps),
    ...propresenterRoutes(deps),
    ...appRoutes(deps),
    ...timecodeRoutes(deps),
    ...outputRoutes(deps),
    ...planRoutes(deps),
    ...roomRoutes(deps),
    ...sceneRoutes(deps),
    ...libraryRoutes(deps),
    ...hardwareRoutes(deps),
    ...commandRoutes(deps, () => routes, SERVER_VERSION),
  );
  registerImageBodies(app);
  registerShowBodies(app);
  registerVistaBodies(app);
  registerSceneBodies(app, { maxModelBytes, maxMvrBytes });
  mountRoutes(app, routes);
  const mcp = registerMcp(app, deps, { version: SERVER_VERSION, ...options.mcp });
  registerStaticWeb(app, options.web);

  app.get(DOCS_PATH, (_request, reply) =>
    reply.type('text/html; charset=utf-8').send(docsHtml(resolveWebDir(options.web))),
  );

  // The WebSocket plugin must be loaded before its routes are declared, hence the nested plugin.
  void app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
  void app.register((instance, _opts, done) => {
    instance.get(
      `${API_PREFIX}/ws`,
      {
        websocket: true,
        preValidation: (request, _reply, hookDone) => {
          try {
            const auth = services.auth.authenticate(credentialsFromRequest(request, true));
            if (!auth) throw BeaconError.unauthorized();
            // A cookie session must come from our own origin (cross-site WebSocket hijacking).
            if (auth.sessionIdHash && !isSameOrigin(request)) {
              throw BeaconError.forbidden('Cross-origin WebSocket rejected');
            }
            request.beaconAuth = auth;
            hookDone();
          } catch (error) {
            hookDone(error as Error);
          }
        },
      },
      (socket, request) => {
        const auth = request.beaconAuth;
        if (!auth) {
          socket.close(4401, 'unauthorized');
          return;
        }
        hub.attach(socket, credentialsFromRequest(request, true), auth.actor);
      },
    );
    done();
  });

  // Engine lifecycle. A failed start is logged, not fatal: the API stays up so an Admin can fix
  // the output configuration (`PUT /outputs` starts the engine once it works).
  const engine = services.engine;
  const unsubscribeEngine = engine.onEvent?.((event) => {
    if (event.type === 'error') {
      app.log[event.fatal ? 'error' : 'warn']({ engine: event }, `engine: ${event.message}`);
    } else {
      app.log.warn({ engine: event }, `engine restarted: ${event.reason}`);
    }
    bus.publish({ topic: ENGINE_EVENTS_TOPIC, data: event });
  });
  app.addHook('onReady', async () => {
    try {
      // Which Enttec widgets also read input is part of the sinks' configuration.
      await engine.setEnttecInputs(inputs.enttecBindings());
      // Before the engine starts, so it asks for the Art-Net routing from the first frame.
      artnetDevices.start();
      await engine.start?.(system.settings.outputs);
      const { running, universeCount, frameRateHz } = engine.stats();
      if (running) {
        app.log.info(`DMX engine running: ${universeCount} universes at ${frameRateHz} Hz`);
      }
    } catch (error) {
      app.log.error({ err: error }, 'engine failed to start; DMX output is off');
    }
    // Compile the open show into the engine (the engine mirrors it, so a failed start or a
    // later restart still has the program).
    services.playback.start();
    services.programmer.start();
    services.program.start();
    services.timecode.start();
    services.autoSave.start();
    services.backups.start();
    void pruneUpgradeCopies(join(options.dataDir, 'backups')).catch((error: unknown) => {
      app.log.warn({ err: error }, 'old upgrade copies could not be deleted');
    });
    system.audit.start((error) => app.log.error({ err: error }, 'audit log write failed'));
    // External input starts listening once the engine is up (a failure is the input's status).
    await inputs.start();
    // Surfaces last: they read the compiled program and never block start-up (a missing MIDI
    // driver or a busy UDP port is reported through `GET /surfaces`, not thrown).
    surfaces.setActivityGate(() => hub.hasSubscribers('surfaces'));
    // Network MIDI first, so surfaces bound to a network peer see its port; a busy UDP port is
    // its status, never thrown. A settings change reopens it.
    await configureNetworkMidi();
    bus.subscribe((event) => {
      if (
        event.topic === 'show.changes' &&
        (event.data as { entity?: string }).entity === 'settings'
      ) {
        void configureNetworkMidi();
      }
    });
    try {
      surfaces.start();
    } catch (error) {
      app.log.error({ err: error }, 'control surfaces failed to start');
    }
    // ProPresenter links connect in the background; failures are their status, never thrown.
    try {
      propresenter.start();
    } catch (error) {
      app.log.error({ err: error }, 'ProPresenter integration failed to start');
    }
  });

  // A new address (another network, a new DHCP lease) needs another certificate, and so does one
  // that is about to end.
  const renewTls = setInterval(() => {
    try {
      const material = tls.port && tls.service?.refresh();
      if (material) tls.port?.update(material);
    } catch (error) {
      app.log.error({ err: error }, 'the HTTPS certificate could not be renewed');
    }
  }, TLS_CHECK_MS).unref();

  app.addHook('onClose', async () => {
    clearInterval(renewTls);
    services.apps.stop();
    try {
      await propresenter.stop();
    } catch (error) {
      app.log.error({ err: error }, 'ProPresenter integration did not stop cleanly');
    }
    // Blank the surfaces' LEDs and release their ports before anything else goes away.
    try {
      surfaces.stop();
    } catch (error) {
      app.log.error({ err: error }, 'control surfaces did not stop cleanly');
    }
    services.timecode.stop();
    services.autoSave.stop();
    await services.backups.stop();
    await services.importer.close();
    hub.close();
    await artnetDevices.close();
    await inputs.stop();
    await rdm.close();
    services.program.stop();
    services.programmer.stop();
    services.limits.stop();
    services.playback.stop();
    unsubscribeEngine?.();
    try {
      await engine.stop?.();
    } catch (error) {
      app.log.error({ err: error }, 'engine did not stop cleanly');
    }
    // Nothing runs commands any more: log the gestures that were still going on.
    limitsLog.flush();
    catalog.close();
    system.close();
  });

  return {
    app,
    services,
    registry,
    hub,
    mcp,
    async listen() {
      const host = options.host ?? system.settings.get('network.host');
      const port = options.port ?? system.settings.get('network.port');
      return app.listen({ host, port });
    },
    async close() {
      await app.close();
    },
  };
}
