import { z } from 'zod';
import { actorSummarySchema } from '../commands/actor.js';
import { showIdSchema } from '../ids.js';
import { backupStateSchema } from './backup.js';
import { timestampSchema } from './common.js';
import { backFromFirstSchema } from './cuelist.js';
import { presetUnlinkModeSchema } from './preset-family.js';
import { inputSourceSchema } from './hardware.js';
import { ignoredConsoleSchema } from './surface.js';
import { ADMIN_PIN_LENGTH_MAX, PIN_MIN_LENGTH } from './user.js';
import { defaultOutputConfig, outputConfigSchema } from './output.js';

/** Default bind address: loopback only (SPEC §9.1, §14). LAN access is an explicit Admin setting. */
export const DEFAULT_NETWORK_HOST = '127.0.0.1';
/** Default HTTP port. 8080 is easy to remember and rarely taken on a lighting desk. */
export const DEFAULT_NETWORK_PORT = 8080;

const hostSchema = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9.:_-]+$/, 'expected a hostname or IP address');

/** A computer that may connect to the Network MIDI session. */
export const networkMidiPeerSchema = z.object({
  name: z.string().min(1).max(200),
  address: z.union([z.ipv4(), z.ipv6()]),
});
export type NetworkMidiAllowedPeer = z.infer<typeof networkMidiPeerSchema>;

const writableShape = {
  /** Bind address. Loopback by default; `0.0.0.0` enables LAN access. Applied on restart. */
  'network.host': hostSchema,
  /** HTTP port. Applied on restart. */
  'network.port': z.number().int().min(1).max(65535),
  /**
   * Serve HTTPS on the same port (SPEC §9.1). This computer itself may keep using HTTP; others
   * are sent to HTTPS. Applied on restart.
   */
  'network.https': z.boolean(),
  /**
   * SPEC §14: the shortest PIN an Admin account may be given (4 is the shortest for everyone).
   * PINs that were set before keep working; their owner is reminded at sign-in.
   */
  'security.adminPinLength': z.number().int().min(PIN_MIN_LENGTH).max(ADMIN_PIN_LENGTH_MAX),
  /** SPEC §3.4: start the server on boot, or only when Beacon is opened. */
  'startup.mode': z.enum(['onOpen', 'onBoot']),
  /** SPEC §4.1: create the default House Lights preset and cuelist for new venues. */
  'venue.createHouseLook': z.boolean(),
  /** SPEC §5.3: Back fades with this time (seconds) instead of the target cue's own timing. */
  'playback.backTimeSec': z.number().min(0).max(3600).nullable(),
  /** SPEC §5.3: what Back does on a cuelist's first cue (a cuelist can override it). */
  'playback.backFromFirst': backFromFirstSchema,
  /**
   * What a value changed on a fixture that uses a preset unlinks (SPEC §4.6): the kind of value
   * changed (`type`), or everything the preset gives it (`preset`).
   */
  'presets.unlink': presetUnlinkModeSchema,
  /** SPEC §5.3: discrete values snap at the end of the delay (0) or at 50 % of the fade (0.5). */
  'playback.snapAt': z.union([z.literal(0), z.literal(0.5)]),
  /** SPEC §10.3: how fast `playback.restoreHouseLook` releases the running cuelists (seconds). */
  'playback.restoreHouseReleaseSec': z.number().min(0).max(3600),
  /** SPEC §10.3: the UI asks for confirmation before "Release All". */
  'playback.confirmReleaseAll': z.boolean(),
  /** SPEC §10.3: the UI asks for confirmation before "Restore House Look". */
  'playback.confirmRestoreHouse': z.boolean(),
  /** SPEC §11: serve the MCP endpoint (`/mcp`). Turning it off ends all MCP sessions. */
  'mcp.enabled': z.boolean(),
  /** SPEC §11.4: cues an AI client records or changes wait for a human's approval. */
  'mcp.requireReview': z.boolean(),
  /** SPEC §11.4: tool/resource/prompt calls per minute and token (burst = the same number). */
  'mcp.rateLimitPerMinute': z.number().int().min(1).max(100_000),
  /** Extra browser origins allowed to call `/mcp` (DNS-rebinding protection). */
  'mcp.allowedOrigins': z.array(z.string().min(1).max(200)).max(50),
  /** SPEC §13: automatic snapshots (Auto-save) on or off. */
  'autosave.enabled': z.boolean(),
  /** SPEC §13: take an Auto-save every `autosave.intervalMinutes` minutes. */
  'autosave.intervalEnabled': z.boolean(),
  'autosave.intervalMinutes': z.number().int().min(5).max(1440),
  /** SPEC §13: the timed Auto-save is skipped when nothing changed since the last snapshot. */
  'autosave.onlyIfChanged': z.boolean(),
  /** SPEC §13: take an Auto-save after `autosave.changes` changes to the show or venue. */
  'autosave.changesEnabled': z.boolean(),
  'autosave.changes': z.number().int().min(5).max(10_000),
  /** SPEC §13: how many Auto-saves are kept per show (older ones are deleted). */
  'autosave.keep': z.number().int().min(5).max(500),
  /** SPEC §13: a restore point when Show Lock is turned on. */
  'restorePoints.showLock.enabled': z.boolean(),
  /** SPEC §13: that restore point is skipped when nothing changed since the last snapshot. */
  'restorePoints.showLock.onlyIfChanged': z.boolean(),
  /** SPEC §13: a restore point at the start of a service (the first GO after a quiet spell). */
  'restorePoints.service.enabled': z.boolean(),
  /** SPEC §13: hours without a GO or jump after which the next one starts a service. */
  'restorePoints.service.idleHours': z.number().int().min(1).max(24),
  /** SPEC §13: a restore point before a Planning Center plan load or sync. */
  'restorePoints.pco.enabled': z.boolean(),
  /** SPEC §13: a daily backup of everything to `backup.folder`. */
  'backup.enabled': z.boolean(),
  /** A folder on another drive or a network folder, as a full path on the server's computer. */
  'backup.folder': z.string().trim().max(1000),
  /** The time of day, `HH:MM` on the server's clock. */
  'backup.time': z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM'),
  /** How many backups are kept in the folder (older ones are deleted). */
  'backup.keep': z.number().int().min(1).max(365),
  /**
   * SPEC §12.1: Network MIDI (RTP-MIDI / AppleMIDI). Other computers (ProPresenter, macOS Network
   * MIDI, rtpMIDI on Windows) connect to this session and appear as MIDI ports. Like OSC it is
   * reachable from other computers only when the server accepts network connections.
   */
  'midi.network.enabled': z.boolean(),
  /** The UDP control port; the data port is the next one. 5004 is the usual RTP-MIDI port. */
  'midi.network.port': z.number().int().min(1024).max(65534),
  /** The session name other computers see. */
  'midi.network.name': z
    .string()
    .trim()
    .min(1)
    .max(40)
    .refine((name) => [...name].every((char) => char >= ' '), 'no control characters'),
  /**
   * The computers an Admin let in. Others that try to connect are listed as waiting. This
   * computer itself is always let in.
   */
  'midi.network.allowed': z.array(networkMidiPeerSchema).max(64),
} as const;

/** Settings an Admin can change (`settings.update`, `PUT /settings`), with defaults. */
export const writableSettingsSchema = z.object({
  'network.host': writableShape['network.host'].default(DEFAULT_NETWORK_HOST),
  'network.port': writableShape['network.port'].default(DEFAULT_NETWORK_PORT),
  'network.https': writableShape['network.https'].default(false),
  'security.adminPinLength': writableShape['security.adminPinLength'].default(PIN_MIN_LENGTH),
  'startup.mode': writableShape['startup.mode'].default('onOpen'),
  'venue.createHouseLook': writableShape['venue.createHouseLook'].default(true),
  'playback.backTimeSec': writableShape['playback.backTimeSec'].default(null),
  'playback.backFromFirst': writableShape['playback.backFromFirst'].default('stay'),
  'presets.unlink': writableShape['presets.unlink'].default('type'),
  'playback.snapAt': writableShape['playback.snapAt'].default(0),
  'playback.restoreHouseReleaseSec': writableShape['playback.restoreHouseReleaseSec'].default(1),
  'playback.confirmReleaseAll': writableShape['playback.confirmReleaseAll'].default(true),
  'playback.confirmRestoreHouse': writableShape['playback.confirmRestoreHouse'].default(false),
  'mcp.enabled': writableShape['mcp.enabled'].default(true),
  'mcp.requireReview': writableShape['mcp.requireReview'].default(true),
  'mcp.rateLimitPerMinute': writableShape['mcp.rateLimitPerMinute'].default(120),
  'mcp.allowedOrigins': writableShape['mcp.allowedOrigins'].default([]),
  'autosave.enabled': writableShape['autosave.enabled'].default(true),
  'autosave.intervalEnabled': writableShape['autosave.intervalEnabled'].default(true),
  'autosave.intervalMinutes': writableShape['autosave.intervalMinutes'].default(30),
  'autosave.onlyIfChanged': writableShape['autosave.onlyIfChanged'].default(true),
  'autosave.changesEnabled': writableShape['autosave.changesEnabled'].default(false),
  'autosave.changes': writableShape['autosave.changes'].default(50),
  'autosave.keep': writableShape['autosave.keep'].default(48),
  'restorePoints.showLock.enabled': writableShape['restorePoints.showLock.enabled'].default(true),
  'restorePoints.showLock.onlyIfChanged':
    writableShape['restorePoints.showLock.onlyIfChanged'].default(true),
  'restorePoints.service.enabled': writableShape['restorePoints.service.enabled'].default(true),
  'restorePoints.service.idleHours': writableShape['restorePoints.service.idleHours'].default(2),
  'restorePoints.pco.enabled': writableShape['restorePoints.pco.enabled'].default(true),
  'backup.enabled': writableShape['backup.enabled'].default(false),
  'backup.folder': writableShape['backup.folder'].default(''),
  'backup.time': writableShape['backup.time'].default('03:00'),
  'backup.keep': writableShape['backup.keep'].default(14),
  'midi.network.enabled': writableShape['midi.network.enabled'].default(false),
  'midi.network.port': writableShape['midi.network.port'].default(5004),
  'midi.network.name': writableShape['midi.network.name'].default('Beacon'),
  'midi.network.allowed': writableShape['midi.network.allowed'].default([]),
});

/** Input of `settings.update`: any subset of the writable settings; unknown keys are rejected. */
export const settingsPatchSchema = z
  .object({
    'network.host': writableShape['network.host'].optional(),
    'network.port': writableShape['network.port'].optional(),
    'network.https': writableShape['network.https'].optional(),
    'security.adminPinLength': writableShape['security.adminPinLength'].optional(),
    'startup.mode': writableShape['startup.mode'].optional(),
    'venue.createHouseLook': writableShape['venue.createHouseLook'].optional(),
    'playback.backTimeSec': writableShape['playback.backTimeSec'].optional(),
    'playback.backFromFirst': writableShape['playback.backFromFirst'].optional(),
    'presets.unlink': writableShape['presets.unlink'].optional(),
    'playback.snapAt': writableShape['playback.snapAt'].optional(),
    'playback.restoreHouseReleaseSec': writableShape['playback.restoreHouseReleaseSec'].optional(),
    'playback.confirmReleaseAll': writableShape['playback.confirmReleaseAll'].optional(),
    'playback.confirmRestoreHouse': writableShape['playback.confirmRestoreHouse'].optional(),
    'mcp.enabled': writableShape['mcp.enabled'].optional(),
    'mcp.requireReview': writableShape['mcp.requireReview'].optional(),
    'mcp.rateLimitPerMinute': writableShape['mcp.rateLimitPerMinute'].optional(),
    'mcp.allowedOrigins': writableShape['mcp.allowedOrigins'].optional(),
    'autosave.enabled': writableShape['autosave.enabled'].optional(),
    'autosave.intervalEnabled': writableShape['autosave.intervalEnabled'].optional(),
    'autosave.intervalMinutes': writableShape['autosave.intervalMinutes'].optional(),
    'autosave.onlyIfChanged': writableShape['autosave.onlyIfChanged'].optional(),
    'autosave.changesEnabled': writableShape['autosave.changesEnabled'].optional(),
    'autosave.changes': writableShape['autosave.changes'].optional(),
    'autosave.keep': writableShape['autosave.keep'].optional(),
    'restorePoints.showLock.enabled': writableShape['restorePoints.showLock.enabled'].optional(),
    'restorePoints.showLock.onlyIfChanged':
      writableShape['restorePoints.showLock.onlyIfChanged'].optional(),
    'restorePoints.service.enabled': writableShape['restorePoints.service.enabled'].optional(),
    'restorePoints.service.idleHours': writableShape['restorePoints.service.idleHours'].optional(),
    'restorePoints.pco.enabled': writableShape['restorePoints.pco.enabled'].optional(),
    'backup.enabled': writableShape['backup.enabled'].optional(),
    'backup.folder': writableShape['backup.folder'].optional(),
    'backup.time': writableShape['backup.time'].optional(),
    'backup.keep': writableShape['backup.keep'].optional(),
    'midi.network.enabled': writableShape['midi.network.enabled'].optional(),
    'midi.network.port': writableShape['midi.network.port'].optional(),
    'midi.network.name': writableShape['midi.network.name'].optional(),
    'midi.network.allowed': writableShape['midi.network.allowed'].optional(),
  })
  .strict();
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
export type WritableSettings = z.infer<typeof writableSettingsSchema>;
export type WritableSettingKey = keyof WritableSettings;

/** Who turned Show Lock on, and when (SPEC §11.4). */
export const showLockInfoSchema = z.object({
  by: actorSummarySchema,
  at: timestampSchema,
});
export type ShowLockInfo = z.infer<typeof showLockInfoSchema>;

/** Show Lock state as served by `GET /show-lock` and `GET /status`. */
export const showLockStateSchema = z.object({
  locked: z.boolean(),
  /** Who locked it; null while unlocked. */
  by: actorSummarySchema.nullable(),
  /** When it was locked; null while unlocked. */
  at: timestampSchema.nullable(),
});
export type ShowLockState = z.infer<typeof showLockStateSchema>;

/**
 * Server-managed settings: changed only by commands (`show.lock`, `show.open`) or their own
 * endpoint (`PUT /outputs`).
 */
const managedSettingsSchema = z.object({
  showLock: z.boolean().default(false),
  /** Who locked the show and when (null while unlocked). */
  showLockedBy: showLockInfoSchema.nullable().default(null),
  currentShowId: showIdSchema.nullable().default(null),
  /**
   * Output configuration (SPEC §8.1, §9.2). Default: sACN multicast on universes 1-16
   * (`DEFAULT_OUTPUT_CONFIG` in `@beacon/core`).
   */
  outputs: outputConfigSchema.default(() => defaultOutputConfig()),
  /**
   * External DMX input sources (SPEC §8.2): sACN, Art-Net and Enttec USB DMX consoles that feed
   * Beacon as merge sources, with their channel triggers. Changed by `input.*` commands.
   */
  inputs: z.array(inputSourceSchema).default([]),
  /** MIDI devices the user dismissed from the "console waiting to be set up" alert (by port name). */
  'surfaces.ignoredPorts': z.array(ignoredConsoleSchema).default([]),
  /** The last scheduled backup; null before the first. */
  backupState: backupStateSchema.nullable().default(null),
});

export const settingsSchema = writableSettingsSchema.extend(managedSettingsSchema.shape);
export type Settings = z.infer<typeof settingsSchema>;
export type SettingKey = keyof Settings;

/** The settings the UI of any signed-in user may read (`GET /settings/ui`). */
export const uiSettingsSchema = z.object({
  'playback.restoreHouseReleaseSec': z.number(),
  'playback.confirmReleaseAll': z.boolean(),
  'playback.confirmRestoreHouse': z.boolean(),
  'playback.backTimeSec': z.number().nullable(),
  'playback.backFromFirst': backFromFirstSchema,
  'playback.snapAt': z.union([z.literal(0), z.literal(0.5)]),
});
export type UiSettings = z.infer<typeof uiSettingsSchema>;
