import type { SerializedDockview } from 'dockview-react';
import { describe, expect, it, vi } from 'vitest';
import { ROLES } from '@beacon/core';
import type { Role } from '@beacon/core';
import { getPanel } from '../src/panels/registry.js';
import {
  DEFAULT_BINDINGS,
  SHORTCUT_DEFINITIONS,
  actionForEvent,
  findConflicts,
} from '../src/state/shortcut-registry.js';
import {
  layoutForPage,
  resolveLayoutSpec,
  PAGE_LAYOUTS,
} from '../src/workspace/default-layouts.js';
import {
  LAYOUT_FORMAT_VERSION,
  documentKey,
  parseStoredLayouts,
  snapshotPage,
  toDocument,
  withActivePage,
  withPage,
} from '../src/workspace/layout-store.js';
import type { LayoutDocument, LayoutSnapshot, LayoutStore } from '../src/workspace/layout-store.js';
import { PageLayouts } from '../src/workspace/page-layouts.js';
import { PageStore } from '../src/workspace/page-store.js';
import type { HashWindow } from '../src/workspace/page-store.js';
import {
  PAGES,
  PAGE_IDS,
  defaultPageForRole,
  getPage,
  hashForPage,
  pageFromHash,
  switcherPages,
  visiblePages,
} from '../src/workspace/pages.js';
import type { PageId } from '../src/workspace/pages.js';
import { actorCan } from '../src/lib/permissions.js';
import { makeMe } from './helpers.js';

function snapshot(label: string, page?: PageId): LayoutSnapshot {
  return {
    dockview: { grid: { label }, panels: {} } as unknown as SerializedDockview,
    popouts: [],
    savedAt: '2026-11-22T10:00:00.000Z',
    ...(page ? { page } : {}),
  };
}

const canFor = (role: Role) => {
  const { actor } = makeMe(role);
  return (permission: Parameters<typeof actorCan>[1]) => actorCan(actor, permission);
};

describe('the pages', () => {
  it('are Patch, 2D, 3D, Consoles, Custom and Compliance, in that order', () => {
    expect(PAGE_IDS).toEqual(['patch', '2d', '3d', 'consoles', 'custom', 'compliance']);
    expect(PAGES.map((page) => page.id)).toEqual([...PAGE_IDS]);
  });

  it('name the main panel of each page; Custom has none', () => {
    expect(PAGES.map((page) => [page.id, page.mainPanel])).toEqual([
      ['patch', 'patch'],
      ['2d', 'plan2d'],
      ['3d', 'visualizer3d'],
      ['consoles', 'surfaces'],
      ['custom', null],
      ['compliance', 'compliance'],
    ]);
    for (const page of PAGES) {
      if (page.mainPanel) expect(getPanel(page.mainPanel)).toBeDefined();
    }
  });

  it('draw the Cuelists panel without a header on the 2D and 3D pages only', () => {
    expect(PAGES.filter((page) => page.bareCuelists).map((page) => page.id)).toEqual(['2d', '3d']);
  });

  it('read and write the URL hash', () => {
    expect(hashForPage('2d')).toBe('#/2d');
    expect(pageFromHash('#/consoles')).toBe('consoles');
    expect(pageFromHash('#/3d?x=1')).toBe('3d');
    expect(pageFromHash('#consoles')).toBe('consoles');
    expect(pageFromHash('#/nope')).toBeNull();
    expect(pageFromHash('')).toBeNull();
    expect(getPage('patch').id).toBe('patch');
  });

  it('start an Operator on Custom and the other roles on the 2D page', () => {
    expect(defaultPageForRole('operator')).toBe('custom');
    expect(defaultPageForRole(null)).toBe('custom');
    expect(defaultPageForRole('programmer')).toBe('2d');
    expect(defaultPageForRole('admin')).toBe('2d');
  });
});

describe('which pages a role sees', () => {
  const ids = (role: Role) => visiblePages(canFor(role), getPanel).map((page) => page.id);

  it('hides Consoles from an Operator (no surfaces.configure) and shows the rest', () => {
    expect(ids('operator')).toEqual(['patch', '2d', '3d', 'custom']);
  });

  it('keeps Compliance out of the page switcher until it is on show', () => {
    const shown = (active: PageId) => switcherPages(PAGES, active).map((page) => page.id);
    expect(shown('2d')).toEqual(['patch', '2d', '3d', 'consoles', 'custom']);
    expect(shown('compliance')).toEqual([...PAGE_IDS]);
  });

  it('shows an Admin every page, and a Programmer all but Compliance', () => {
    expect(ids('programmer')).toEqual(PAGE_IDS.filter((id) => id !== 'compliance'));
    expect(ids('admin')).toEqual([...PAGE_IDS]);
  });

  it('hides a page whose main panel the role lost, and one whose panel is not registered', () => {
    const { actor } = makeMe('admin');
    const without = { ...actor, permissions: actor.permissions.filter((p) => p !== 'show.view') };
    const visible = visiblePages((permission) => actorCan(without, permission), getPanel);
    expect(visible.map((page) => page.id)).toEqual(['consoles', 'custom', 'compliance']);
    expect(
      visiblePages(
        () => true,
        () => undefined,
      ).map((page) => page.id),
    ).toEqual(['custom']);
  });
});

describe('the default page layouts', () => {
  /** Where each panel of a spec ends up, as a share of the width and height of the workspace. */
  function shares(page: PageId) {
    const spec = layoutForPage(page, 'admin');
    return spec;
  }

  it('give the main panel three quarters of the width on 2D, 3D and Consoles', () => {
    for (const page of ['2d', '3d', 'consoles'] as const) {
      const spec = shares(page);
      const main = getPage(page).mainPanel;
      expect(spec[0]?.panel).toBe(main);
      // The first split is the right column, a quarter of the width.
      const column = spec[1];
      expect(column?.direction).toBe('right');
      expect(column?.ratio).toBeCloseTo(0.25);
      expect(column?.reference).toBe(main);
    }
  });

  it('put the Cuelists panel above the main visual at 36% of the height, on 2D and 3D', () => {
    for (const page of ['2d', '3d'] as const) {
      const cuelists = layoutForPage(page, 'admin').find((entry) => entry.panel === 'cuelistTabs');
      expect(cuelists).toMatchObject({
        reference: getPage(page).mainPanel,
        direction: 'above',
        ratio: 0.36,
      });
      // The right column is added first, so it runs the full height next to the cuelists.
      const order = layoutForPage(page, 'admin').map((entry) => entry.panel);
      expect(order.indexOf('programmer')).toBeLessThan(order.indexOf('cuelistTabs'));
      expect(order).toContain('playback');
    }
  });

  it('give the Patch page a 70% main panel and the library in a 30% column (adding fixtures is a popup)', () => {
    const spec = layoutForPage('patch', 'admin');
    expect(spec[0]?.panel).toBe('patch');
    expect(spec[1]).toMatchObject({ panel: 'library', direction: 'right', ratio: 0.3 });
    expect(spec.map((entry) => entry.panel)).not.toContain('patchAdd');
    expect(spec.find((entry) => entry.panel === 'fixtureDetails')).toMatchObject({
      reference: 'patch',
      direction: 'below',
    });
  });

  it('does not put Art-Net Devices on the Patch page: it opens as a window', () => {
    expect(layoutForPage('patch', 'admin').some((e) => e.panel === 'artnetDevices')).toBe(false);
  });

  it('skip the Patch page panels that are not registered yet, and keep the rest connected', () => {
    const resolved = resolveLayoutSpec(PAGE_LAYOUTS.patch, getPanel, () => true);
    const panels = resolved.map((entry) => entry.panel);
    // `fixtureDetails` and `patchAdd` arrive with the Patch panels branch: absent or present, the
    // layout is valid and every kept placement refers to a kept panel.
    expect(panels).toContain('patch');
    expect(panels).toContain('library');
    for (const entry of resolved) {
      if (entry.reference) expect(panels).toContain(entry.reference);
    }
    const missing = resolveLayoutSpec(
      PAGE_LAYOUTS.patch,
      (id) => (id === 'patch' || id === 'library' ? getPanel(id) : undefined),
      () => true,
    );
    expect(missing.map((entry) => entry.panel)).toEqual(['patch', 'library']);
  });

  it('only name panels that exist, and none that a settings screen owns', () => {
    const optional = new Set(['fixtureDetails', 'patchAdd']);
    for (const page of PAGES) {
      for (const entry of page.spec) {
        if (!optional.has(entry.panel)) expect(getPanel(entry.panel)).toBeDefined();
      }
    }
  });

  it('use the role layouts for Custom (today’s layout)', () => {
    for (const role of ROLES) {
      expect(layoutForPage('custom', role)).toBe(layoutForPage('custom', role));
    }
    expect(layoutForPage('custom', 'operator')).toEqual([{ panel: 'service' }]);
    expect(layoutForPage('custom', 'admin').length).toBeGreaterThan(3);
  });

  it('leave a user without a right of use with only what they may see', () => {
    const operator = resolveLayoutSpec(PAGE_LAYOUTS['2d'], getPanel, canFor('operator'));
    // An Operator may not use the programmer (needs program.edit), so the column falls back.
    expect(operator.map((entry) => entry.panel)).toContain('plan2d');
    for (const entry of operator) {
      if (entry.reference) {
        expect(operator.map((other) => other.panel)).toContain(entry.reference);
      }
    }
  });
});

describe('the default page shortcuts', () => {
  it('are Ctrl+Alt+1 to 5, in the workspace scope, and clash with nothing', () => {
    const pageActions = SHORTCUT_DEFINITIONS.filter((definition) =>
      definition.action.startsWith('page'),
    );
    expect(pageActions.map((definition) => definition.defaults)).toEqual([
      ['Mod+Alt+1'],
      ['Mod+Alt+2'],
      ['Mod+Alt+3'],
      ['Mod+Alt+4'],
      ['Mod+Alt+5'],
    ]);
    expect(pageActions.every((definition) => definition.scope === 'workspace')).toBe(true);
    for (const page of PAGES) {
      if (page.shortcut === null) continue;
      const [binding] = DEFAULT_BINDINGS[page.shortcut];
      expect(binding).toBeDefined();
      expect(findConflicts(DEFAULT_BINDINGS, page.shortcut, binding ?? '')).toEqual([]);
    }
  });

  it('are matched from the physical digit key, so Option-digit on a Mac works too', () => {
    const event = new KeyboardEvent('keydown', {
      key: '¡',
      code: 'Digit1',
      ctrlKey: true,
      altKey: true,
    });
    expect(actionForEvent(event, DEFAULT_BINDINGS, 'workspace')).toBe('pagePatch');
    const plain = new KeyboardEvent('keydown', { key: '2', code: 'Digit2', ctrlKey: true });
    expect(actionForEvent(plain, DEFAULT_BINDINGS, 'workspace')).toBeNull();
  });
});

describe('the page store (URL hash)', () => {
  function fakeWindow(hash = ''): HashWindow & {
    fire: () => void;
    replaced: string[];
    hash: string;
  } {
    let listener: (() => void) | undefined;
    const win = {
      hash,
      replaced: [] as string[],
      location: {
        get hash() {
          return win.hash;
        },
        set hash(value: string) {
          win.hash = value;
          listener?.();
        },
      },
      history: {
        replaceState: (_data: unknown, _unused: string, url?: string | URL | null) => {
          win.replaced.push(String(url));
          win.hash = String(url);
        },
      },
      addEventListener: (_type: 'hashchange', fn: () => void) => {
        listener = fn;
      },
      removeEventListener: () => {
        listener = undefined;
      },
      fire: () => listener?.(),
    };
    return win;
  }

  it('opens the page the URL names when the user may see it', () => {
    const store = new PageStore(fakeWindow('#/consoles'), PAGE_IDS, 'custom');
    expect(store.get()).toBe('consoles');
  });

  it('falls back when the URL names nothing, an unknown page or a hidden page', () => {
    expect(new PageStore(fakeWindow(''), PAGE_IDS, '2d').get()).toBe('2d');
    expect(new PageStore(fakeWindow('#/nope'), PAGE_IDS, '2d').get()).toBe('2d');
    expect(new PageStore(fakeWindow('#/consoles'), ['patch', '2d', 'custom'], '2d').get()).toBe(
      '2d',
    );
  });

  it('changes the hash and tells subscribers when a page is chosen', () => {
    const win = fakeWindow('');
    const store = new PageStore(win, PAGE_IDS, '2d');
    const heard = vi.fn();
    store.subscribe(heard);
    store.set('patch');
    expect(win.hash).toBe('#/patch');
    expect(store.get()).toBe('patch');
    expect(heard).toHaveBeenCalledTimes(1);
    store.set('patch');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('follows the address bar (back button, hand-edited hash)', () => {
    const win = fakeWindow('#/2d');
    const store = new PageStore(win, PAGE_IDS, 'custom');
    const heard = vi.fn();
    store.subscribe(heard);
    win.hash = '#/3d';
    win.fire();
    expect(store.get()).toBe('3d');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('refuses a page the user may not see', () => {
    const store = new PageStore(fakeWindow(''), ['2d', 'custom'], '2d');
    store.set('consoles');
    expect(store.get()).toBe('2d');
  });

  it('puts the page it shows into the URL without adding a history entry', () => {
    const win = fakeWindow('');
    const store = new PageStore(win, PAGE_IDS, '2d');
    store.syncHash();
    expect(win.replaced).toEqual(['#/2d']);
    store.syncHash();
    expect(win.replaced).toEqual(['#/2d']);
  });

  it('moves to the new start page when the saved layouts arrive, unless the URL names a page', () => {
    const none = new PageStore(fakeWindow(''), ['custom'], 'custom');
    none.configure(PAGE_IDS, '3d');
    expect(none.get()).toBe('3d');
    const named = new PageStore(fakeWindow('#/patch'), ['custom'], 'custom');
    named.configure(PAGE_IDS, '3d');
    expect(named.get()).toBe('patch');
  });
});

describe('layout format 2: one layout per page', () => {
  it('reads an old single layout as the Custom page, and keeps the user on it', () => {
    const old = snapshot('what I had');
    expect(toDocument(old)).toEqual({
      version: LAYOUT_FORMAT_VERSION,
      pages: { custom: old },
      activePage: 'custom',
    });
  });

  it('reads a version 2 document, dropping pages and snapshots it does not know', () => {
    const doc = {
      version: 2,
      pages: { '2d': snapshot('a'), nope: snapshot('b'), '3d': { broken: true } },
      activePage: '2d',
    };
    expect(toDocument(doc)).toEqual({
      version: 2,
      pages: { '2d': snapshot('a') },
      activePage: '2d',
    });
    expect(toDocument({ version: 2, pages: {}, activePage: 'nope' })).toEqual({
      version: 2,
      pages: {},
    });
  });

  it('ignores anything else', () => {
    expect(toDocument(null)).toBeNull();
    expect(toDocument('x')).toBeNull();
    expect(toDocument({ version: 3, pages: {} })).toBeNull();
    expect(toDocument({ nope: 1 })).toBeNull();
  });

  it('migrates a version 1 browser entry (one snapshot as `current`) into the Custom page', () => {
    const old = snapshot('browser');
    const stored = parseStoredLayouts(
      JSON.stringify({ version: 1, current: old, named: { Service: snapshot('service') } }),
    );
    expect(stored.version).toBe(2);
    expect(stored.current).toEqual({ version: 2, pages: { custom: old }, activePage: 'custom' });
    // Named layouts of before belong to Custom.
    expect(snapshotPage(stored.named['Service'] as LayoutSnapshot)).toBe('custom');
    expect(snapshotPage(snapshot('x', '3d'))).toBe('3d');
  });

  it('reads a version 2 browser entry as it is, and an unknown version as empty', () => {
    const doc: LayoutDocument = { version: 2, pages: { '3d': snapshot('viz') }, activePage: '3d' };
    expect(
      parseStoredLayouts(JSON.stringify({ version: 2, current: doc, named: {} })).current,
    ).toEqual(doc);
    expect(
      parseStoredLayouts(JSON.stringify({ version: 9, current: doc, named: {} })).current,
    ).toBeNull();
  });

  it('replaces one page and leaves the rest', () => {
    const doc = withPage(null, '2d', snapshot('plan'));
    const both = withPage(doc, 'patch', snapshot('patch'));
    expect(Object.keys(both.pages).sort()).toEqual(['2d', 'patch']);
    const reset = withPage(both, '2d', null);
    expect(Object.keys(reset.pages)).toEqual(['patch']);
    expect(withActivePage(reset, '3d').activePage).toBe('3d');
    // The originals are not changed.
    expect(Object.keys(both.pages).sort()).toEqual(['2d', 'patch']);
  });

  it('ignores the time a layout was saved, but not the page it is for', () => {
    const a = withPage(null, '2d', snapshot('plan'));
    const later = withPage(null, '2d', {
      ...snapshot('plan'),
      savedAt: '2030-01-01T00:00:00.000Z',
    });
    expect(documentKey(a)).toBe(documentKey(later));
    expect(documentKey(a)).not.toBe(documentKey(withPage(null, '3d', snapshot('plan'))));
    expect(documentKey(a)).not.toBe(documentKey(withActivePage(a, '2d')));
  });
});

describe('PageLayouts: which layout a page opens with, and what gets saved', () => {
  function fakeStore() {
    const saved: LayoutDocument[] = [];
    const store = {
      saveCurrent: vi.fn((_user: string, doc: LayoutDocument) => {
        saved.push(doc);
        return Promise.resolve();
      }),
    } as unknown as LayoutStore;
    return { store, saved };
  }
  const stored = (over: {
    current?: LayoutDocument | null;
    roleDefault?: LayoutDocument | null;
  }) => ({
    version: 2 as const,
    current: over.current ?? null,
    named: {},
    roleDefault: over.roleDefault ?? null,
  });
  const doc = (
    pages: Partial<Record<PageId, LayoutSnapshot>>,
    activePage?: PageId,
  ): LayoutDocument => ({
    version: 2,
    pages,
    ...(activePage ? { activePage } : {}),
  });

  it('opens a page with the user’s own layout, else the published one, else the default', () => {
    const { store } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(
      stored({
        current: doc({ '2d': snapshot('mine') }),
        roleDefault: doc({ '2d': snapshot('published 2d'), '3d': snapshot('published 3d') }),
      }),
    );
    expect(layouts.snapshotFor('2d', false)).toEqual(snapshot('mine'));
    expect(layouts.snapshotFor('3d', false)).toEqual(snapshot('published 3d'));
    expect(layouts.snapshotFor('patch', false)).toBeNull();
    expect(layouts.publishedSnapshot('2d')).toEqual(snapshot('published 2d'));
  });

  it('opens the published layout first for a user whose layout is locked', () => {
    const { store } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(
      stored({
        current: doc({ custom: snapshot('mine') }),
        roleDefault: doc({ custom: snapshot('published') }),
      }),
    );
    expect(layouts.snapshotFor('custom', true)).toEqual(snapshot('published'));
    expect(layouts.snapshotFor('custom', false)).toEqual(snapshot('mine'));
  });

  it('saves nothing over layouts that could not be read, until a whole one is chosen', async () => {
    const { store, saved } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.loadFailed();
    await layouts.record('2d', snapshot('default'));
    await layouts.setActive('3d');
    expect(layouts.snapshotFor('2d', false)).toEqual(snapshot('default'));
    expect(saved).toEqual([]);

    await layouts.adoptShared('s1', doc({ '2d': snapshot('shared') }));
    await layouts.record('3d', snapshot('mine'));
    expect(saved).toHaveLength(2);
  });

  it('starts on the page the user was on, else the published page, else the role’s page', () => {
    const { store } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(stored({}));
    expect(layouts.startPage(PAGE_IDS, 'admin', false)).toBe('2d');
    expect(layouts.startPage(PAGE_IDS, 'operator', false)).toBe('custom');
    layouts.load(stored({ roleDefault: doc({}, '3d') }));
    expect(layouts.startPage(PAGE_IDS, 'admin', false)).toBe('3d');
    layouts.load(stored({ current: doc({}, 'patch'), roleDefault: doc({}, '3d') }));
    expect(layouts.startPage(PAGE_IDS, 'admin', false)).toBe('patch');
    // A page the user may not see is skipped.
    expect(layouts.startPage(['2d', '3d', 'custom'], 'admin', false)).toBe('3d');
    expect(layouts.startPage([], 'admin', false)).toBe('custom');
  });

  it('keeps a user whose layout is locked on the one published page', () => {
    const { store } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(
      stored({ current: doc({}, '3d'), roleDefault: doc({ custom: snapshot('p') }, 'custom') }),
    );
    expect(layouts.startPage(PAGE_IDS, 'operator', true)).toBe('custom');
    layouts.load(stored({}));
    expect(layouts.startPage(PAGE_IDS, 'operator', true)).toBe('custom');
  });

  it('saves a changed page together with the others, and remembers the page shown', async () => {
    const { store, saved } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(stored({ current: doc({ patch: snapshot('patch') }) }));
    await layouts.setActive('2d');
    await layouts.record('2d', snapshot('plan'));
    const last = saved.at(-1);
    expect(Object.keys(last?.pages ?? {}).sort()).toEqual(['2d', 'patch']);
    expect(last?.activePage).toBe('2d');
  });

  it('does not save a first page switch of a user who has changed nothing', async () => {
    const { store, saved } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(stored({}));
    await layouts.setActive('patch');
    expect(saved).toEqual([]);
    // ... but their first change carries the page they are on.
    await layouts.record('patch', snapshot('patch'));
    expect(saved.at(-1)?.activePage).toBe('patch');
  });

  it('resets one page by forgetting its layout only', async () => {
    const { store, saved } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(stored({ current: doc({ '2d': snapshot('a'), '3d': snapshot('b') }) }));
    await layouts.clear('2d');
    expect(Object.keys(saved.at(-1)?.pages ?? {})).toEqual(['3d']);
    expect(layouts.snapshotFor('2d', false)).toBeNull();
    expect(layouts.snapshotFor('3d', false)).toEqual(snapshot('b'));
  });

  it('builds the document to publish from the open pages over the saved ones', () => {
    const { store } = fakeStore();
    const layouts = new PageLayouts(store, 'u');
    layouts.load(
      stored({ current: doc({ patch: snapshot('saved patch'), '2d': snapshot('old') }) }),
    );
    const published = layouts.documentWith({ '2d': snapshot('live') }, '2d');
    expect(published.pages.patch).toEqual(snapshot('saved patch'));
    expect(published.pages['2d']).toEqual(snapshot('live'));
    expect(published.activePage).toBe('2d');
  });
});
