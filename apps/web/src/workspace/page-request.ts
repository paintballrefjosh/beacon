import type { PageId } from './pages.js';

/** "Show this page, and this panel on it." */
export interface PageRequest {
  page: PageId;
  /** A panel to bring to the front there (added when the page's layout lacks it). */
  panel?: string;
}

/**
 * How a screen outside the workspace shell (the Settings window) sends the user to a page: the
 * workspace listens and switches, and the Settings window listens and closes. A tiny module-level
 * channel like the 2D plan's Preview request, because those screens do not share a React tree.
 */
const listeners = new Set<(request: PageRequest) => void>();

export const pageRequests = {
  request(request: PageRequest): void {
    for (const listener of [...listeners]) listener(request);
  },
  subscribe(listener: (request: PageRequest) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
