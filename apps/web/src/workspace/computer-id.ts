const KEY = 'beacon.computerId';

/**
 * An id for this computer (really this browser profile), made up once and kept. The working
 * layout is saved under it, so two computers signed in as the same user keep their own
 * arrangement and the shared layout last loaded on each one. `undefined` when the browser
 * keeps nothing (the layout is then the user's single one, as before).
 */
export function computerId(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null,
): string | undefined {
  try {
    const store = storage === undefined ? globalThis.localStorage : storage;
    if (!store) return undefined;
    const known = store.getItem(KEY);
    if (known) return known;
    const made = globalThis.crypto.randomUUID();
    store.setItem(KEY, made);
    return made;
  } catch {
    return undefined;
  }
}
