const KEY = 'beacon.setupGuide';

/**
 * Whether the setup guide should open by itself. Set when the first Admin is created in this
 * browser and cleared when the guide is finished or closed, so a reload in between brings it back
 * and nobody else ever sees it unasked (Help > Setup guide… opens it any time).
 */
export const setupGuideState = {
  isPending(): boolean {
    try {
      return window.localStorage.getItem(KEY) === 'pending';
    } catch {
      return false;
    }
  },
  markPending(): void {
    try {
      window.localStorage.setItem(KEY, 'pending');
    } catch {
      // Storage is off: the guide is still in the Help menu.
    }
  },
  clear(): void {
    try {
      window.localStorage.removeItem(KEY);
    } catch {
      // nothing was stored either
    }
  },
};
