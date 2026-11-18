import { useQuery } from '@tanstack/react-query';
import { useClient } from './session.js';

/** Operator-facing playback settings (SPEC §10.3: confirmations are configurable). */
export interface PlaybackSettings {
  /** Ask before Release All. Server default: true. */
  confirmReleaseAll: boolean;
  /** Ask (instead of press-and-hold) before Restore House Look. Server default: false. */
  confirmRestoreHouse: boolean;
}

export const PLAYBACK_SETTING_DEFAULTS: PlaybackSettings = {
  confirmReleaseAll: true,
  confirmRestoreHouse: false,
};

/** Read the two flags out of a settings object, using the defaults for anything missing. */
export function playbackSettingsFrom(settings: unknown): PlaybackSettings {
  const record = (typeof settings === 'object' && settings !== null ? settings : {}) as Record<
    string,
    unknown
  >;
  const flag = (key: string, fallback: boolean): boolean => {
    const value = record[key];
    return typeof value === 'boolean' ? value : fallback;
  };
  return {
    confirmReleaseAll: flag(
      'playback.confirmReleaseAll',
      PLAYBACK_SETTING_DEFAULTS.confirmReleaseAll,
    ),
    confirmRestoreHouse: flag(
      'playback.confirmRestoreHouse',
      PLAYBACK_SETTING_DEFAULTS.confirmRestoreHouse,
    ),
  };
}

/**
 * The playback settings. `GET /settings` needs `system.settings`, which Operators lack, so a
 * refusal (or an older server without the keys) quietly means "use the defaults": the safe
 * ones, with Release All confirmed.
 */
export function usePlaybackSettings(): PlaybackSettings {
  const client = useClient();
  const query = useQuery({
    queryKey: ['settings', 'playback'] as const,
    queryFn: () => client.getSettings(),
    retry: false,
    staleTime: 60_000,
  });
  return playbackSettingsFrom(query.data);
}
