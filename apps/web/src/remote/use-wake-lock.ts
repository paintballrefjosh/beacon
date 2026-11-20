import { useEffect, useState } from 'react';

export type WakeLockState = 'unsupported' | 'pending' | 'active' | 'failed';

interface WakeLockSentinelLike {
  release(): Promise<void>;
  addEventListener(type: 'release', listener: () => void): void;
}

interface WakeLockApi {
  request(type: 'screen'): Promise<WakeLockSentinelLike>;
}

/** The Screen Wake Lock API when this browser (and a secure context) offers it. */
export function wakeLockApi(nav: Navigator = navigator): WakeLockApi | null {
  const api = (nav as Navigator & { wakeLock?: WakeLockApi }).wakeLock;
  return api && typeof api.request === 'function' ? api : null;
}

/**
 * Keep the screen on while `enabled` (a volunteer on a ladder does not want the phone to
 * sleep). The browser drops the lock when the page is hidden, so it is asked for again when the
 * page comes back. Without the API (plain HTTP on a LAN address, older browsers) it reports
 * `unsupported` and does nothing else.
 */
export function useWakeLock(enabled: boolean): WakeLockState {
  const [state, setState] = useState<WakeLockState>(() =>
    wakeLockApi() ? 'pending' : 'unsupported',
  );
  useEffect(() => {
    const api = wakeLockApi();
    if (!api) {
      setState('unsupported');
      return;
    }
    if (!enabled) return;
    let sentinel: WakeLockSentinelLike | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const next = await api.request('screen');
        if (cancelled) {
          void next.release().catch(() => undefined);
          return;
        }
        sentinel = next;
        setState('active');
        next.addEventListener('release', () => {
          if (sentinel === next) sentinel = null;
          if (!cancelled) setState('pending');
        });
      } catch {
        if (!cancelled) setState('failed');
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && sentinel === null) void acquire();
    };
    void acquire();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void sentinel?.release().catch(() => undefined);
    };
  }, [enabled]);
  return state;
}
