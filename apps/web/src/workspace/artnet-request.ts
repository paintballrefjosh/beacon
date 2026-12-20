/** "Show the Art-Net devices, and this part of them." */
export interface ArtnetRequest {
  /** `unmapped`: scroll to the nodes that are not mapped and focus the first one. */
  focus?: 'unmapped';
}

/**
 * How the menu, the status bar and Output Settings open the Art-Net devices window: the workspace
 * listens and shows it, and the Settings window listens and closes. A tiny module-level channel
 * like {@link pageRequests}, because those screens do not share a React tree.
 */
const listeners = new Set<(request: ArtnetRequest) => void>();

export const artnetRequests = {
  request(request: ArtnetRequest = {}): void {
    for (const listener of [...listeners]) listener(request);
  },
  subscribe(listener: (request: ArtnetRequest) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
