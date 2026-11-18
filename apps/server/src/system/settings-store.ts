import type { z } from 'zod';
import { settingsSchema } from '@beacon/core';
import type { OutputConfig, Settings, SettingKey, ShowId } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { nowIso } from './util.js';

// The settings schemas live in `@beacon/core` (`settings.update` is a registry command). They are
// re-exported here for the server's own modules.
export { settingsPatchSchema, settingsSchema, writableSettingsSchema } from '@beacon/core';
export type {
  Settings,
  SettingKey,
  SettingsPatch,
  WritableSettingKey,
  WritableSettings,
} from '@beacon/core';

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
