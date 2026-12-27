import type { Actor, CommandContext, LimitHit, TlsStatus } from '@beacon/core';
import type { ArtNetNode, DiscoverArtNetOptions, Ipv4Interface } from '@beacon/protocols';
import type { FastifyBaseLogger } from 'fastify';
import type { AuthService } from './auth/auth-service.js';
import type { Catalog } from './catalog/catalog.js';
import type { AutoSaveService } from './catalog/auto-save.js';
import type { RestorePointService } from './catalog/restore-points.js';
import type { EngineFacade } from './engine/facade.js';
import type { ArtnetDeviceService } from './hardware/artnet-devices.js';
import type { InputService } from './hardware/inputs.js';
import type { PcoService } from './integrations/pco/pco-service.js';
import type { RdmService } from './hardware/rdm-service.js';
import type { SerialLister } from './hardware/serial.js';
import type { LimitsService } from './limits/limits-service.js';
import type { LibraryService } from './library/library-service.js';
import type { ChangeEmitter, EventBus } from './events/bus.js';
import type { PlaybackService } from './playback/playback-service.js';
import type { BackupService } from './backup/backup-service.js';
import type { AppsService } from './integrations/apps/apps-service.js';
import type { ProPresenterManager } from './integrations/propresenter/manager.js';
import type { SurfaceManager } from './surfaces/surface-manager.js';
import type { TimecodeService } from './timecode/timecode-service.js';
import type { ProgramService } from './playback/program-service.js';
import type { ProgrammerService } from './playback/programmer-service.js';
import type { SystemDb } from './system/system-db.js';
import type { ImportWorker } from './import-worker/import-worker.js';
import type { Uploads } from './uploads.js';
import { ChangeRecorder } from './undo/recorder.js';
import type { UndoService } from './undo/undo-service.js';

/** Live master state the engine facade does not expose back (it is write-only). */
export interface LiveState {
  grandMaster: number;
  blackout: boolean;
}

/**
 * Host network access, injectable so tests never touch the real network (Art-Net discovery
 * broadcasts) and the output API can be exercised with known interfaces.
 */
export interface NetworkServices {
  listInterfaces(): Ipv4Interface[];
  discoverArtNetNodes(options: DiscoverArtNetOptions): Promise<ArtNetNode[]>;
}

/** Everything handlers, routes and the WebSocket hub share. */
export interface Services {
  dataDir: string;
  system: SystemDb;
  catalog: Catalog;
  /** Automatic restore points: start of a service, before a Planning Center import (SPEC §13). */
  restorePoints: RestorePointService;
  /** Auto-save: timed and change-counted snapshots of the open show (SPEC §13). */
  autoSave: AutoSaveService;
  /** Daily backups to another drive or network folder (SPEC §13). */
  backups: BackupService;
  auth: AuthService;
  engine: EngineFacade;
  network: NetworkServices;
  bus: EventBus;
  changes: ChangeEmitter;
  /** Per-actor undo/redo history (SPEC §9.5). */
  undo: UndoService;
  live: LiveState;
  /** Compiles the open show for the engine and keeps it in step (see `playback/`). */
  program: ProgramService;
  /** The venue's limits on fixtures and masters (docs/design/limits.md). */
  limits: LimitsService;
  /** Per-actor programmer buffers and the live programmer layer. */
  programmer: ProgrammerService;
  /** Cuelist runtime state and the transport commands' helper. */
  playback: PlaybackService;
  /** The fixture library (bundled OFL, user library, RDM auto-match). */
  library: LibraryService;
  /** External DMX input: sACN / Art-Net / Enttec sources, merge and triggers (SPEC §8.2). */
  inputs: InputService;
  /** RDM lines, discovery and device operations (SPEC §8.3). */
  rdm: RdmService;
  /** Continuous Art-Net device discovery and the port assignment view (SPEC §8.1.1). */
  artnetDevices: ArtnetDeviceService;
  /** Serial ports that look like USB DMX widgets. */
  serial: SerialLister;
  /** Control surface runtime: MIDI/OSC input, feedback, learn (SPEC §12). */
  surfaces: SurfaceManager;
  /** Planning Center Services connection and read API (SPEC §12.2). */
  pco: PcoService;
  /** ProPresenter connections and slide triggers (SPEC §12.2). */
  propresenter: ProPresenterManager;
  /** Programs with an API token that offer macros, such as the slides app (SPEC §12.2). */
  apps: AppsService;
  /** Timecode sources (MTC, internal generator) and timecode-triggered cues (M8). */
  timecode: TimecodeService;
  /** Files uploaded ahead of the command that uses them (MVR files, GDTF pictures). */
  uploads: Uploads;
  /** Converts uploaded fixture and MVR files outside the server's own thread. */
  importer: ImportWorker;
  /** HTTPS as it is served now (SPEC §9.1). */
  https: { status(): TlsStatus; authorityPem(): string | null };
  /** Largest room model (glTF/GLB) accepted, in bytes. */
  maxModelBytes: number;
  logger: FastifyBaseLogger;
  now: () => number;
}

/** The registry's per-call context (`CommandRegistry<ServerContext>`). */
export interface ServerContext extends CommandContext {
  services: Services;
  /**
   * Collects the entity changes this call makes (see `undo/`). Handlers write through an
   * `EntityWriter`, which records here; the undo and changes middleware read it afterwards.
   */
  recorder: ChangeRecorder;
  /** What limits did to this call's values (see `limits/enforce.ts`). */
  limitHits: LimitHit[];
  /**
   * A handler sets this when the call edited the open show's data without recording entity
   * changes (a published layout). Auto-save counts the call as a change.
   */
  countsAsEdit?: boolean;
  /**
   * The caller's undo group (`X-Beacon-Undo-Group`): undoable calls of one gesture that carry
   * the same group become one undo step, even when they are different commands (a drag that
   * moves fixtures and the room objects they carry).
   */
  undoGroup?: string;
}

/** Build the context for one command call: reads Show Lock and the open show once, up front. */
export function createContext(
  services: Services,
  actor: Actor,
  requestId?: string,
  undoGroup?: string,
): ServerContext {
  const ctx: ServerContext = {
    actor,
    services,
    recorder: new ChangeRecorder(),
    limitHits: [],
    showLocked: services.system.settings.showLocked,
    showId: services.system.settings.currentShowId,
  };
  if (requestId !== undefined) ctx.requestId = requestId;
  if (undoGroup !== undefined) ctx.undoGroup = undoGroup;
  return ctx;
}
