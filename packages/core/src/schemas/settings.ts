import { z } from 'zod';
import { actorSummarySchema } from '../commands/actor.js';
import { showIdSchema } from '../ids.js';
import { timestampSchema } from './common.js';
import { backFromFirstSchema } from './cuelist.js';
import { inputSourceSchema } from './hardware.js';
import { ignoredConsoleSchema } from './surface.js';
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

const writableShape = {
  /** Bind address. Loopback by default; `0.0.0.0` enables LAN access. Applied on restart. */
  'network.host': hostSchema,
  /** HTTP port. Applied on restart. */
  'network.port': z.number().int().min(1).max(65535),
  /** SPEC §3.4: start the server on boot, or only when Beacon is opened. */
  'startup.mode': z.enum(['onOpen', 'onBoot']),
  /** SPEC §4.1: create the default House Lights preset and cuelist for new venues. */
  'venue.createHouseLook': z.boolean(),
  /** SPEC §5.2: clear the programmer after recording a cue or preset. */
  'programmer.clearAfterRecord': z.boolean(),
  /** SPEC §5.3: Back fades with this time (seconds) instead of the target cue's own timing. */
  'playback.backTimeSec': z.number().min(0).max(3600).nullable(),
  /** SPEC §5.3: what Back does on a cuelist's first cue (a cuelist can override it). */
  'playback.backFromFirst': backFromFirstSchema,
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
} as const;

/** Settings an Admin can change (`settings.update`, `PUT /settings`), with defaults. */
export const writableSettingsSchema = z.object({
  'network.host': writableShape['network.host'].default(DEFAULT_NETWORK_HOST),
  'network.port': writableShape['network.port'].default(DEFAULT_NETWORK_PORT),
  'startup.mode': writableShape['startup.mode'].default('onOpen'),
  'venue.createHouseLook': writableShape['venue.createHouseLook'].default(true),
  'programmer.clearAfterRecord': writableShape['programmer.clearAfterRecord'].default(true),
  'playback.backTimeSec': writableShape['playback.backTimeSec'].default(null),
  'playback.backFromFirst': writableShape['playback.backFromFirst'].default('stay'),
  'playback.snapAt': writableShape['playback.snapAt'].default(0),
  'playback.restoreHouseReleaseSec': writableShape['playback.restoreHouseReleaseSec'].default(1),
  'playback.confirmReleaseAll': writableShape['playback.confirmReleaseAll'].default(true),
  'playback.confirmRestoreHouse': writableShape['playback.confirmRestoreHouse'].default(false),
  'mcp.enabled': writableShape['mcp.enabled'].default(true),
  'mcp.requireReview': writableShape['mcp.requireReview'].default(true),
  'mcp.rateLimitPerMinute': writableShape['mcp.rateLimitPerMinute'].default(120),
  'mcp.allowedOrigins': writableShape['mcp.allowedOrigins'].default([]),
});

/** Input of `settings.update`: any subset of the writable settings; unknown keys are rejected. */
export const settingsPatchSchema = z
  .object({
    'network.host': writableShape['network.host'].optional(),
    'network.port': writableShape['network.port'].optional(),
    'startup.mode': writableShape['startup.mode'].optional(),
    'venue.createHouseLook': writableShape['venue.createHouseLook'].optional(),
    'programmer.clearAfterRecord': writableShape['programmer.clearAfterRecord'].optional(),
    'playback.backTimeSec': writableShape['playback.backTimeSec'].optional(),
    'playback.backFromFirst': writableShape['playback.backFromFirst'].optional(),
    'playback.snapAt': writableShape['playback.snapAt'].optional(),
    'playback.restoreHouseReleaseSec': writableShape['playback.restoreHouseReleaseSec'].optional(),
    'playback.confirmReleaseAll': writableShape['playback.confirmReleaseAll'].optional(),
    'playback.confirmRestoreHouse': writableShape['playback.confirmRestoreHouse'].optional(),
    'mcp.enabled': writableShape['mcp.enabled'].optional(),
    'mcp.requireReview': writableShape['mcp.requireReview'].optional(),
    'mcp.rateLimitPerMinute': writableShape['mcp.rateLimitPerMinute'].optional(),
    'mcp.allowedOrigins': writableShape['mcp.allowedOrigins'].optional(),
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
  'programmer.clearAfterRecord': z.boolean(),
});
export type UiSettings = z.infer<typeof uiSettingsSchema>;
