import { useEffect } from 'react';

/**
 * "Set this device up as a control surface." The top bar's alert for a plugged-in device nobody
 * has set up asks for the add-surface dialog on the Consoles page, prefilled with the device's
 * ports and the template that fits. The Consoles page may not be mounted yet (the click also
 * switches pages), so the request waits for it, and expires after a few seconds so a page opened
 * much later does not pop a dialog unprompted.
 */
export interface SurfaceSetupRequest {
  /** What to call the surface (the device's name). */
  name: string;
  inputName?: string | undefined;
  outputName?: string | undefined;
  templateId?: string | undefined;
}

const EXPIRES_MS = 10_000;

let pending: { request: SurfaceSetupRequest; at: number } | null = null;
const listeners = new Set<() => void>();

export const surfaceSetupRequest = {
  request(request: SurfaceSetupRequest): void {
    pending = { request, at: Date.now() };
    for (const listener of [...listeners]) listener();
  },
  /** Take the pending request (once), clearing it. */
  take(): SurfaceSetupRequest | null {
    const current = pending;
    pending = null;
    return current && Date.now() - current.at < EXPIRES_MS ? current.request : null;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Called by the Consoles panel: run `onRequest` for a request made before or after it mounted. */
export function useSurfaceSetupRequest(onRequest: (request: SurfaceSetupRequest) => void): void {
  useEffect(() => {
    const run = () => {
      const request = surfaceSetupRequest.take();
      if (request) onRequest(request);
    };
    run();
    return surfaceSetupRequest.subscribe(run);
  }, [onRequest]);
}
