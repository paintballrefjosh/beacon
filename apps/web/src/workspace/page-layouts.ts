import type { Role } from '@beacon/core';
import { withActivePage, withPage, withSharedId } from './layout-store.js';
import type { LayoutDocument, LayoutSnapshot, LayoutStore, StoredLayouts } from './layout-store.js';
import { defaultPageForRole } from './pages.js';
import type { PageId } from './pages.js';

/**
 * The user's layouts as the workspace holds them while it runs: one snapshot per page, the
 * layouts an Admin published for the role, and the page the user is on. It is the single place
 * that decides which snapshot a page starts from and writes changes to the store, so each page's
 * dockview only has to say "this page changed".
 *
 * - **Which snapshot a page starts from:** the user's own saved layout of that page, else the
 *   page of the published role layout, else nothing (the built-in default applies). A user whose
 *   layout is locked gets the published layout first: it is what the Admin wants them to see.
 * - **Which page the user starts on:** the one in the URL (the caller decides that), else the
 *   page they were last on, else the one the published layout was published from, else the
 *   role's page (`defaultPageForRole`).
 * - **Old layouts:** a store hands over a single old snapshot as the Custom page already
 *   (`toDocument`), so a user keeps what they had and lands on it.
 */
export class PageLayouts {
  readonly #store: LayoutStore;
  readonly #userKey: string;
  #current: LayoutDocument | null = null;
  #roleDefault: LayoutDocument | null = null;
  /** The page being shown; saved with the layouts so the next sign-in starts there. */
  #active: PageId | null = null;
  /** False while what is saved is unknown: saving then would replace it with the defaults. */
  #keep = true;
  readonly #listeners = new Set<() => void>();

  constructor(store: LayoutStore, userKey: string) {
    this.#store = store;
    this.#userKey = userKey;
  }

  /** Take what the store loaded. */
  load(stored: StoredLayouts): void {
    this.#current = stored.current;
    this.#roleDefault = stored.roleDefault ?? null;
    this.#keep = true;
  }

  /**
   * The saved layouts could not be read. The defaults are shown, and changes to them are not saved,
   * so the user's own layouts are still there the next time.
   */
  loadFailed(): void {
    this.#keep = false;
  }

  /** Called after the working layout changed (a page was arranged, a shared layout was loaded). */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** The shared layout this computer's arrangement was loaded from, if any. */
  get sharedId(): string | null {
    return this.#current?.sharedId ?? null;
  }

  /**
   * Make a shared layout the working layout of this computer (the pages that are open are
   * restored from it by the workspace). It stays until another one is chosen, also after a restart.
   */
  adoptShared(sharedId: string, document: LayoutDocument): Promise<void> {
    // A whole layout the user chose: it replaces the saved one, also when that could not be read.
    this.#keep = true;
    return this.#save(withSharedId(document, sharedId));
  }

  /** The working layout no longer comes from a shared layout (it was deleted). */
  forgetShared(): Promise<void> {
    if (!this.#current?.sharedId) return Promise.resolve();
    return this.#save(withSharedId(this.#current, null));
  }

  /** The user's own layouts (the working document), `null` before anything was saved. */
  get current(): LayoutDocument | null {
    return this.#current;
  }

  get roleDefault(): LayoutDocument | null {
    return this.#roleDefault;
  }

  /** The snapshot a page opens with, or `null` for the built-in default. */
  snapshotFor(page: PageId, locked: boolean): LayoutSnapshot | null {
    const own = this.#current?.pages[page] ?? null;
    const published = this.#roleDefault?.pages[page] ?? null;
    return (locked ? (published ?? own) : (own ?? published)) ?? null;
  }

  /** The published layout of a page, which "Reset this page to default" goes back to. */
  publishedSnapshot(page: PageId): LayoutSnapshot | null {
    return this.#roleDefault?.pages[page] ?? null;
  }

  /**
   * The page to start on among the ones the user may see. A locked layout is a single page: the
   * one that was published (else the one they last used, else Custom, where the role layout is).
   */
  startPage(allowed: readonly PageId[], role: Role | null, locked: boolean): PageId {
    const candidates: (PageId | undefined)[] = locked
      ? [this.#roleDefault?.activePage, this.#current?.activePage, 'custom']
      : [this.#current?.activePage, this.#roleDefault?.activePage, defaultPageForRole(role)];
    for (const candidate of candidates) {
      if (candidate && allowed.includes(candidate)) return candidate;
    }
    return allowed[0] ?? 'custom';
  }

  /** The layout of a page changed: remember it and save it (the store debounces). */
  record(page: PageId, snapshot: LayoutSnapshot): Promise<void> {
    return this.#save(withPage(this.#current, page, snapshot));
  }

  /** A page goes back to its default: forget its saved layout. */
  clear(page: PageId): Promise<void> {
    return this.#save(withPage(this.#current, page, null));
  }

  /** The user went to another page: the next sign-in starts there. */
  setActive(page: PageId): Promise<void> {
    this.#active = page;
    // A user with nothing saved yet stays that way until they change a layout: the role's start
    // page is their default, and a page switch alone is not worth a saved layout.
    if (!this.#current || this.#current.activePage === page) return Promise.resolve();
    return this.#save(this.#current);
  }

  #save(document: LayoutDocument): Promise<void> {
    this.#current = this.#active ? withActivePage(document, this.#active) : document;
    for (const listener of [...this.#listeners]) listener();
    if (!this.#keep) return Promise.resolve();
    return this.#store.saveCurrent(this.#userKey, this.#current);
  }

  /**
   * All the user's layouts, with `live` (the pages that are open, captured just now) laid over
   * what was saved: what an Admin publishes as the role default.
   */
  documentWith(live: Partial<Record<PageId, LayoutSnapshot>>, activePage: PageId): LayoutDocument {
    let document = this.#current;
    for (const [page, snapshot] of Object.entries(live)) {
      document = withPage(document, page as PageId, snapshot);
    }
    return withActivePage(document, activePage);
  }
}
