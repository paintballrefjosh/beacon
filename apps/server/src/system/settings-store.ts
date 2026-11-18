import { z } from 'zod';
import { defaultOutputConfig, outputConfigSchema, showIdSchema } from '@beacon/core';
import type { OutputConfig, ShowId } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { DEFAULT_HOST, DEFAULT_PORT } from '../config.js';
import { nowIso } from './util.js';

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
  /** SPEC §5.3: discrete values snap at the end of the delay (0) or at 50 % of the fade (0.5). */
  'playback.snapAt': z.union([z.literal(0), z.literal(0.5)]),
} as const;

/** Settings an Admin can change through `PUT /settings` (`system.settings`), with defaults. */
export const writableSettingsSchema = z.object({
  'network.host': writableShape['network.host'].default(DEFAULT_HOST),
  'network.port': writableShape['network.port'].default(DEFAULT_PORT),
  'startup.mode': writableShape['startup.mode'].default('onOpen'),
  'venue.createHouseLook': writableShape['venue.createHouseLook'].default(true),
  'programmer.clearAfterRecord': writableShape['programmer.clearAfterRecord'].default(true),
  'playback.backTimeSec': writableShape['playback.backTimeSec'].default(null),
  'playback.snapAt': writableShape['playback.snapAt'].default(0),
});

/** Body of `PUT /settings`: any subset of the writable settings; unknown keys are rejected. */
export const settingsPatchSchema = z
  .object({
    'network.host': writableShape['network.host'].optional(),
    'network.port': writableShape['network.port'].optional(),
    'startup.mode': writableShape['startup.mode'].optional(),
    'venue.createHouseLook': writableShape['venue.createHouseLook'].optional(),
    'programmer.clearAfterRecord': writableShape['programmer.clearAfterRecord'].optional(),
    'playback.backTimeSec': writableShape['playback.backTimeSec'].optional(),
    'playback.snapAt': writableShape['playback.snapAt'].optional(),
  })
  .strict();
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
export type WritableSettings = z.infer<typeof writableSettingsSchema>;
export type WritableSettingKey = keyof WritableSettings;

/**
 * Server-managed settings: changed only by commands (`show.lock`, `show.open`) or their own
 * endpoint (`PUT /outputs`).
 */
const managedSettingsSchema = z.object({
  showLock: z.boolean().default(false),
  currentShowId: showIdSchema.nullable().default(null),
  /**
   * Output configuration (SPEC §8.1, §9.2). Default: sACN multicast on universes 1-16
   * (`DEFAULT_OUTPUT_CONFIG` in `@beacon/core`).
   */
  outputs: outputConfigSchema.default(() => defaultOutputConfig()),
});

export const settingsSchema = writableSettingsSchema.extend(managedSettingsSchema.shape);
export type Settings = z.infer<typeof settingsSchema>;
export type SettingKey = keyof Settings;

const KEY_SCHEMAS = settingsSchema.shape;

export class SettingsStore {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  get<K extends SettingKey>(key: K): Settings[K] {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string } | undefined;
    const schema = KEY_SCHEMAS[key] as unknown as z.ZodType<Settings[K]>;
    if (row) {
      const parsed = schema.safeParse(JSON.parse(row.value));
      if (parsed.success) return parsed.data;
    }
    return schema.parse(undefined);
  }

  set<K extends SettingKey>(key: K, value: Settings[K]): void {
    this.#db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso(this.#now));
  }

  all(): Settings {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(KEY_SCHEMAS) as SettingKey[]) result[key] = this.get(key);
    return result as Settings;
  }

  get showLocked(): boolean {
    return this.get('showLock');
  }

  get currentShowId(): ShowId | null {
    return this.get('currentShowId');
  }

  get outputs(): OutputConfig {
    return this.get('outputs');
  }
}
