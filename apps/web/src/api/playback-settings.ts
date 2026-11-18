import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '../lib/changes.js';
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
 * The playback settings every role may read (`GET /settings/ui`). While they load, or if the
 * server cannot answer, the safe defaults apply (Release All is confirmed). An Admin changing a
 * setting refreshes them live (`settings` change events).
 */
export function usePlaybackSettings(): PlaybackSettings {
  const client = useClient();
  const query = useQuery({
    queryKey: queryKeys.uiSettings,
    queryFn: () => client.getUiSettings(),
    retry: false,
    staleTime: 60_000,
  });
  return playbackSettingsFrom(query.data);
}
