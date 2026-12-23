import { BeaconError } from '@beacon/core';
import type { Layout } from '@beacon/core';
import type { SerializedDockview } from 'dockview-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalStorageLayoutStore } from '../src/workspace/layout-store.js';
import type {
  KeyValueStorage,
  LayoutDocument,
  LayoutSnapshot,
} from '../src/workspace/layout-store.js';
import {
  MIN_AUTOSAVE_DELAY_MS,
  ServerLayoutStore,
  pickStartupLayout,
} from '../src/workspace/server-layout-store.js';
import type { LayoutApi } from '../src/workspace/server-layout-store.js';

class MemoryStorage implements KeyValueStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

function snapshot(label: string, savedAt = '2026-11-16T10:00:00.000Z'): LayoutSnapshot {
  return {
    dockview: { grid: { label }, panels: {} } as unknown as SerializedDockview,
    popouts: [],
    savedAt,
  };
}

/** The working layout as the store now keeps it: a document with one snapshot as the Custom page. */
function doc(label: string, savedAt = '2026-11-16T10:00:00.000Z'): LayoutDocument {
  return { version: 2, pages: { custom: snapshot(label, savedAt) }, activePage: 'custom' };
}

let seq = 0;
function layout(over: Partial<Layout> & Pick<Layout, 'name'>): Layout {
  seq++;
  return {
    id: `layout-${seq}` as Layout['id'],
    scope: 'user',
    ownerId: 'user-1' as Layout['ownerId'],
    current: false,
    computerId: null,
    payload: snapshot(over.name) as unknown as Layout['payload'],
    createdAt: '2026-11-16T10:00:00.000Z',
    updatedAt: '2026-11-16T10:00:00.000Z',
    ...over,
  };
}

/** An in-memory `/layouts` that records the writes it receives. */
class FakeLayoutApi implements LayoutApi {
  layouts: Layout[] = [];
  readonly writes: string[] = [];
  failWith: Error | null = null;
  listError: Error | null = null;

  private fail(): void {
    if (this.failWith) throw this.failWith;
  }

  listLayouts = vi.fn((options?: { all?: boolean }) => {
    if (this.listError) return Promise.reject(this.listError);
    void options;
    return Promise.resolve([...this.layouts]);
  });

  saveCurrentLayout = vi.fn((payload: Layout['payload'], computerId?: string) => {
    this.writes.push('current');
    if (this.failWith) return Promise.reject(this.failWith);
    const existing = this.layouts.find((l) => l.current && l.computerId === (computerId ?? null));
    const next = layout({
      name: 'Current',
      current: true,
      computerId: computerId ?? null,
      payload,
    });
    if (existing) {
      this.layouts = this.layouts.map((l) => (l === existing ? { ...next, id: existing.id } : l));
      return Promise.resolve({ ...next, id: existing.id });
    }
    this.layouts.push(next);
    return Promise.resolve(next);
  });

  createLayout = vi.fn((name: string, payload: Layout['payload']) => {
    this.writes.push(`create:${name}`);
    if (this.layouts.some((l) => l.name.toLowerCase() === name.toLowerCase() && !l.current)) {
      return Promise.reject(BeaconError.conflict('exists'));
    }
    const next = layout({ name, payload });
    this.layouts.push(next);
    return Promise.resolve(next);
  });

  createSharedLayout = vi.fn((name: string, payload: Layout['payload']) => {
    this.writes.push(`shared:${name}`);
    if (
      this.layouts.some((l) => l.scope === 'shared' && l.name.toLowerCase() === name.toLowerCase())
    ) {
      return Promise.reject(BeaconError.conflict('exists'));
    }
    const next = layout({ name, scope: 'shared', ownerId: null, payload });
    this.layouts.push(next);
    return Promise.resolve(next);
  });

  updateLayout = vi.fn((id: string, change: { name?: string; payload?: Layout['payload'] }) => {
    this.writes.push(`update:${id}`);
    const found = this.layouts.find((l) => l.id === id);
    if (!found) return Promise.reject(BeaconError.notFound('no layout'));
    const next = { ...found, ...change };
    this.layouts = this.layouts.map((l) => (l === found ? next : l));
    return Promise.resolve(next);
  });

  deleteLayout = vi.fn((id: string) => {
    this.writes.push(`delete:${id}`);
    this.layouts = this.layouts.filter((l) => l.id !== id);
    return Promise.resolve({ layoutId: id as Layout['id'], deleted: true as const });
  });

  publishLayout = vi.fn((id: string, role: string, name?: string) => {
    this.writes.push(`publish:${role}`);
    const source = this.layouts.find((l) => l.id === id);
    const next = layout({
      name: name ?? source?.name ?? 'x',
      scope: 'role',
      ownerId: null,
      role: role as Layout['role'],
      payload: source?.payload ?? {},
    });
    this.layouts = [...this.layouts.filter((l) => !(l.scope === 'role' && l.role === role)), next];
    return Promise.resolve(next);
  });

  unpublishLayout = vi.fn((role: string) => {
    this.writes.push(`unpublish:${role}`);
    this.layouts = this.layouts.filter((l) => !(l.scope === 'role' && l.role === role));
    return Promise.resolve({ role, removed: true });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('autosave of the working layout', () => {
  it('waits at least 2 s of quiet, then writes only the newest layout once', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api, autosaveDelayMs: 100 });
    await store.load('u');
    await store.saveCurrent('u', doc('a'));
    await store.saveCurrent('u', doc('b'));
    await store.saveCurrent('u', doc('c'));
    // A delay shorter than the floor is raised to it.
    await vi.advanceTimersByTimeAsync(MIN_AUTOSAVE_DELAY_MS - 100);
    expect(api.saveCurrentLayout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    expect(api.layouts.find((l) => l.current)?.payload).toMatchObject({
      version: 2,
      pages: { custom: { dockview: { grid: { label: 'c' } } } },
    });
    store.dispose();
  });

  it('restarts the wait on every change', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.saveCurrent('u', doc('a'));
    await vi.advanceTimersByTimeAsync(2000);
    await store.saveCurrent('u', doc('b'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(api.saveCurrentLayout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('does not write a layout that is already saved (only the timestamp differs)', async () => {
    const api = new FakeLayoutApi();
    api.layouts = [layout({ name: 'Current', current: true, payload: snapshot('a') as never })];
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.saveCurrent('u', doc('a', '2030-01-01T00:00:00.000Z'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.saveCurrentLayout).not.toHaveBeenCalled();

    await store.saveCurrent('u', doc('changed'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    // Saving the same content again (a layout event without a real change) writes nothing.
    await store.saveCurrent('u', doc('changed', '2031-01-01T00:00:00.000Z'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('treats an adopted (just restored) layout as saved', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    store.adopt(doc('built-in default'));
    await store.saveCurrent('u', doc('built-in default', '2032-01-01T00:00:00.000Z'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.saveCurrentLayout).not.toHaveBeenCalled();
    store.dispose();
  });

  it('flush writes a pending change at once', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.saveCurrent('u', doc('late'));
    await store.flush();
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    store.dispose();
  });
});

describe('leaving the page', () => {
  const label = (stored: { current: LayoutDocument | null }) =>
    (stored.current?.pages.custom?.dockview.grid as unknown as { label: string } | undefined)
      ?.label;

  it('sends a pending change at once, in a request that outlives the page', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api, leaving: new MemoryStorage() });
    await store.load('u');
    store.leave(); // nothing changed
    expect(api.saveCurrentLayout).not.toHaveBeenCalled();
    await store.saveCurrent('u', doc('late'));
    store.leave();
    expect(api.saveCurrentLayout.mock.calls[0]).toMatchObject([{}, undefined, { keepalive: true }]);
    store.dispose();
  });

  it('a reload opens with the change even when the save has not arrived', async () => {
    const leaving = new MemoryStorage();
    const api = new FakeLayoutApi();
    api.layouts.push(layout({ name: 'Current', current: true, payload: doc('old') as never }));
    const before = new ServerLayoutStore({ client: api, leaving });
    await before.load('u');
    await before.saveCurrent('u', doc('late'));
    api.failWith = BeaconError.internal('aborted');
    before.leave();
    before.dispose();
    api.failWith = null;

    const after = new ServerLayoutStore({ client: api, leaving });
    expect(label(await after.load('u'))).toBe('late');
    // It reaches the server too, and is used only once.
    await vi.advanceTimersByTimeAsync(3000);
    expect(api.layouts.find((l) => l.current)?.payload).toMatchObject(doc('late'));
    expect(leaving.data.size).toBe(0);
    after.dispose();
  });

  it('ignores what was kept for another user, or long ago', async () => {
    for (const [user, wait] of [
      ['someone else', 0],
      ['u', 61_000],
    ] as const) {
      const leaving = new MemoryStorage();
      const api = new FakeLayoutApi();
      const before = new ServerLayoutStore({ client: api, leaving });
      await before.load('u');
      await before.saveCurrent('u', doc('late'));
      api.failWith = BeaconError.internal('aborted');
      before.leave();
      before.dispose();
      await vi.advanceTimersByTimeAsync(wait);
      const after = new ServerLayoutStore({ client: api, leaving });
      expect((await after.load(user)).current).toBeNull();
      after.dispose();
    }
  });
});

describe('failed saves', () => {
  it('retries quietly with growing waits and keeps the newest layout', async () => {
    const api = new FakeLayoutApi();
    api.failWith = BeaconError.internal('offline');
    const store = new ServerLayoutStore({ client: api, retryDelaysMs: [1000, 3000] });
    const states: string[] = [];
    store.onSaveState((state) => states.push(state));
    await store.load('u');
    await store.saveCurrent('u', doc('a'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    expect(store.saveState).toBe('offline');

    await store.saveCurrent('u', doc('b')); // a newer layout replaces the failed one
    await vi.advanceTimersByTimeAsync(3000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(2);

    api.failWith = null;
    await vi.advanceTimersByTimeAsync(3100); // next retry, after the 3 s wait
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(3);
    expect(api.layouts.find((l) => l.current)?.payload).toMatchObject({
      pages: { custom: { dockview: { grid: { label: 'b' } } } },
    });
    expect(store.saveState).toBe('saved');
    expect(states).toContain('offline');
    store.dispose();
  });

  it('stops writing when an Admin locks the layout meanwhile', async () => {
    const api = new FakeLayoutApi();
    api.failWith = BeaconError.forbidden('locked');
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.saveCurrent('u', doc('a'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(store.saveState).toBe('locked');
    await store.saveCurrent('u', doc('b'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    store.dispose();
  });
});

describe('a locked layout', () => {
  it('never writes: not the working layout, not named layouts', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    store.setLocked(true);
    await store.saveCurrent('u', doc('a'));
    await vi.advanceTimersByTimeAsync(10_000);
    await store.flush();
    expect(api.writes).toEqual([]);
    await expect(store.saveNamed('u', 'Mine', snapshot('m'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(store.deleteNamed('u', 'Mine')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(store.clearCurrent()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(api.writes).toEqual([]);
    expect(store.saveState).toBe('locked');
    store.dispose();
  });

  it('drops a pending autosave when the lock arrives', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.saveCurrent('u', doc('a'));
    store.setLocked(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.writes).toEqual([]);
    store.dispose();
  });
});

describe('named layouts', () => {
  it('saves, overwrites, renames and deletes by name', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.saveNamed('u', 'Service', snapshot('one'));
    await store.saveNamed('u', 'service', snapshot('two')); // same name, any case: overwrite
    expect(api.layouts.filter((l) => !l.current)).toHaveLength(1);
    expect((await store.load('u')).named['Service']).toMatchObject({
      dockview: { grid: { label: 'two' } },
    });

    await store.renameNamed('u', 'Service', 'Sunday');
    expect(Object.keys((await store.load('u')).named)).toEqual(['Sunday']);

    await store.deleteNamed('u', 'Sunday');
    expect((await store.load('u')).named).toEqual({});
  });

  it('updates the existing layout when the name was taken since the last read', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u'); // knows no layouts
    api.layouts.push(layout({ name: 'Service', payload: snapshot('old') as never }));
    await store.saveNamed('u', 'Service', snapshot('new'));
    expect(api.layouts.filter((l) => l.name === 'Service')).toHaveLength(1);
    expect(api.layouts[0]?.payload).toMatchObject({ dockview: { grid: { label: 'new' } } });
  });

  it('clearCurrent deletes the working layout and forgets what was saved', async () => {
    const api = new FakeLayoutApi();
    api.layouts = [layout({ name: 'Current', current: true, payload: snapshot('a') as never })];
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.clearCurrent();
    expect(api.layouts).toEqual([]);
    // The same layout is a change again now (nothing is saved any more).
    await store.saveCurrent('u', doc('a'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    store.dispose();
  });
});

describe('loading and the startup order', () => {
  it('returns the working layout, named layouts and the role default', async () => {
    const api = new FakeLayoutApi();
    api.layouts = [
      layout({ name: 'Current', current: true, payload: snapshot('mine') as never }),
      layout({ name: 'Programming', payload: snapshot('programming') as never }),
      layout({
        name: 'Operator default',
        scope: 'role',
        ownerId: null,
        role: 'operator',
        payload: snapshot('default') as never,
      }),
    ];
    const stored = await new ServerLayoutStore({ client: api }).load('u');
    expect(stored.current).toMatchObject({
      pages: { custom: { dockview: { grid: { label: 'mine' } } } },
    });
    expect(Object.keys(stored.named)).toEqual(['Programming']);
    expect(stored.roleDefault).toMatchObject({
      pages: { custom: { dockview: { grid: { label: 'default' } } } },
    });
  });

  it('ignores payloads that are not layouts', async () => {
    const api = new FakeLayoutApi();
    api.layouts = [layout({ name: 'Current', current: true, payload: { nope: 1 } })];
    const stored = await new ServerLayoutStore({ client: api }).load('u');
    expect(stored.current).toBeNull();
  });

  it('opens: own working layout, then the role default, then the built-in layout', () => {
    const own = doc('own');
    const published = doc('published');
    const empty = { version: 2 as const, current: null, named: {} };
    expect(pickStartupLayout({ ...empty, current: own, roleDefault: published }, false)).toEqual({
      layouts: own,
      source: 'current',
    });
    expect(pickStartupLayout({ ...empty, roleDefault: published }, false)).toEqual({
      layouts: published,
      source: 'roleDefault',
    });
    expect(pickStartupLayout(empty, false)).toBeNull();
    expect(pickStartupLayout({ ...empty, current: null, roleDefault: null }, true)).toBeNull();
  });

  it('opens the published default first for a user whose layout is locked', () => {
    const own = doc('own');
    const published = doc('published');
    const empty = { version: 2 as const, current: null, named: {} };
    expect(pickStartupLayout({ ...empty, current: own, roleDefault: published }, true)).toEqual({
      layouts: published,
      source: 'roleDefault',
    });
    // No default published: the layout they were given before still opens.
    expect(pickStartupLayout({ ...empty, current: own }, true)).toEqual({
      layouts: own,
      source: 'current',
    });
  });
});

describe('migration from the browser', () => {
  async function legacyWith(data: {
    current?: LayoutSnapshot;
    named?: Record<string, LayoutSnapshot>;
  }) {
    // What a browser holds from before pages: the version 1 container with one single snapshot.
    const storage = new MemoryStorage();
    storage.setItem(
      'beacon.layouts.v1.u',
      JSON.stringify({ version: 1, current: data.current ?? null, named: data.named ?? {} }),
    );
    return Promise.resolve(new LocalStorageLayoutStore(storage));
  }

  it('copies the browser layouts to the server on the first load, once', async () => {
    const api = new FakeLayoutApi();
    const marks = new MemoryStorage();
    const legacy = await legacyWith({
      current: snapshot('browser working'),
      named: { Service: snapshot('browser service') },
    });
    const store = new ServerLayoutStore({ client: api, legacy, migrationMarks: marks });
    const first = await store.load('u');
    // The single old layout becomes the Custom page of the new format.
    expect(first.current).toMatchObject({
      version: 2,
      activePage: 'custom',
      pages: { custom: { dockview: { grid: { label: 'browser working' } } } },
    });
    expect(Object.keys(first.named)).toEqual(['Service']);
    expect(api.writes).toEqual(['current', 'create:Service']);
    expect(marks.getItem('beacon.layouts.migrated.u')).not.toBeNull();

    // A later sign-in (even after the server copy was deleted) does not upload again.
    api.layouts = [];
    api.writes.length = 0;
    const second = await new ServerLayoutStore({ client: api, legacy, migrationMarks: marks }).load(
      'u',
    );
    expect(api.writes).toEqual([]);
    expect(second.current).toBeNull();
  });

  it('keeps what the server already has', async () => {
    const api = new FakeLayoutApi();
    api.layouts = [
      layout({ name: 'Current', current: true, payload: snapshot('server working') as never }),
      layout({ name: 'service', payload: snapshot('server service') as never }),
    ];
    const legacy = await legacyWith({
      current: snapshot('browser working'),
      named: { Service: snapshot('browser service'), Extra: snapshot('browser extra') },
    });
    const store = new ServerLayoutStore({
      client: api,
      legacy,
      migrationMarks: new MemoryStorage(),
    });
    const stored = await store.load('u');
    expect(api.writes).toEqual(['create:Extra']);
    expect(stored.current).toMatchObject({
      pages: { custom: { dockview: { grid: { label: 'server working' } } } },
    });
    expect(stored.named['service']).toMatchObject({
      dockview: { grid: { label: 'server service' } },
    });
  });

  it('tries again next time when the server refuses or is unreachable', async () => {
    const api = new FakeLayoutApi();
    api.failWith = BeaconError.internal('offline');
    const marks = new MemoryStorage();
    const legacy = await legacyWith({ current: snapshot('browser working') });
    const stored = await new ServerLayoutStore({
      client: api,
      legacy,
      migrationMarks: marks,
    }).load('u');
    expect(stored.current).toBeNull();
    expect(marks.getItem('beacon.layouts.migrated.u')).toBeNull();

    api.failWith = null;
    const again = await new ServerLayoutStore({
      client: api,
      legacy,
      migrationMarks: marks,
    }).load('u');
    expect(again.current).toMatchObject({
      pages: { custom: { dockview: { grid: { label: 'browser working' } } } },
    });
  });

  it('does nothing without a place to remember it, and nothing for a locked user', async () => {
    const api = new FakeLayoutApi();
    const legacy = await legacyWith({ current: snapshot('browser working') });
    await new ServerLayoutStore({ client: api, legacy }).load('u');
    expect(api.writes).toEqual([]);

    const locked = new ServerLayoutStore({
      client: api,
      legacy,
      migrationMarks: new MemoryStorage(),
    });
    locked.setLocked(true);
    await locked.load('u');
    expect(api.writes).toEqual([]);
  });
});

describe('role defaults (Admin)', () => {
  it('publishes the layout on screen, lists defaults and unpublishes', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    await store.publish('operator', doc('operator layout'), 'Operator default');
    expect(api.writes).toEqual(['current', 'publish:operator']);
    expect(api.publishLayout).toHaveBeenCalledWith(
      expect.any(String),
      'operator',
      'Operator default',
    );
    const defaults = await store.publishedDefaults();
    expect(defaults.operator?.name).toBe('Operator default');
    expect(defaults.admin).toBeUndefined();

    await store.unpublish('operator');
    expect(await store.publishedDefaults()).toEqual({});
  });

  it('the published layout carries the pop-out placements', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    const withPopout: LayoutDocument = doc('two screens');
    withPopout.pages.custom = {
      ...snapshot('two screens'),
      popouts: [
        {
          groupId: 'g2',
          bounds: { left: 1480, top: 40, width: 1200, height: 640 },
          screen: {
            label: 'Side display',
            isPrimary: false,
            left: 1440,
            top: 0,
            width: 1280,
            height: 720,
          },
        },
      ],
    };
    await store.publish('operator', withPopout, 'Operator default');
    const published = api.layouts.find((l) => l.scope === 'role');
    expect(
      (published?.payload as unknown as LayoutDocument).pages.custom?.popouts[0]?.screen?.label,
    ).toBe('Side display');
    // ... and comes back as the role default for the Operator.
    const loaded = await new ServerLayoutStore({ client: api }).load('o');
    expect(loaded.roleDefault?.pages.custom?.popouts[0]?.groupId).toBe('g2');
  });
});

describe('a working layout per computer', () => {
  it('keeps each computer its own arrangement for the same user', async () => {
    const api = new FakeLayoutApi();
    const booth = new ServerLayoutStore({
      client: api,
      computerId: 'booth',
      autosaveDelayMs: 2000,
    });
    const foh = new ServerLayoutStore({ client: api, computerId: 'foh', autosaveDelayMs: 2000 });
    await booth.load('u');
    await foh.load('u');
    await booth.saveCurrent('u', doc('booth'));
    await foh.saveCurrent('u', doc('foh'));
    await vi.advanceTimersByTimeAsync(2500);
    expect(api.layouts.filter((l) => l.current)).toHaveLength(2);

    const again = await new ServerLayoutStore({ client: api, computerId: 'booth' }).load('u');
    expect(again.current?.pages.custom?.dockview).toMatchObject({ grid: { label: 'booth' } });
    booth.dispose();
    foh.dispose();
  });

  it('starts a new computer from the working layout made before computers had one', async () => {
    const api = new FakeLayoutApi();
    api.layouts.push(
      layout({
        name: 'Current',
        current: true,
        payload: doc('old') as unknown as Layout['payload'],
      }),
    );
    const store = new ServerLayoutStore({ client: api, computerId: 'booth' });
    const loaded = await store.load('u');
    expect(loaded.current?.pages.custom?.dockview).toMatchObject({ grid: { label: 'old' } });
    // The same arrangement is not written again; a change is written under this computer.
    await store.saveCurrent('u', doc('old'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(api.saveCurrentLayout).toHaveBeenCalledTimes(1);
    expect(api.layouts.some((l) => l.current && l.computerId === 'booth')).toBe(true);
    store.dispose();
  });
});

describe('shared layouts', () => {
  it('creates, lists, updates, renames and deletes a whole-workspace layout', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api, computerId: 'booth' });
    await store.load('u');
    const created = await store.createShared('Booth', { ...doc('a'), sharedId: 'ignored' });
    // What is stored never names another shared layout.
    expect(api.layouts.find((l) => l.id === created.id)?.payload).not.toHaveProperty('sharedId');
    expect((await store.listShared()).map((s) => s.name)).toEqual(['Booth']);
    await store.updateShared(created.id, doc('b'));
    await store.renameShared(created.id, 'Booth 2');
    const [only] = await store.listShared();
    expect(only?.name).toBe('Booth 2');
    expect(only?.document.pages.custom?.dockview).toMatchObject({ grid: { label: 'b' } });
    await expect(store.createShared('booth 2', doc('c'))).rejects.toThrow();
    await store.deleteShared(created.id);
    expect(await store.listShared()).toEqual([]);
    store.dispose();
  });

  it('does not write shared layouts when the layout is locked', async () => {
    const api = new FakeLayoutApi();
    const store = new ServerLayoutStore({ client: api });
    await store.load('u');
    store.setLocked(true);
    await expect(store.createShared('X', doc('a'))).rejects.toThrow();
    expect(api.createSharedLayout).not.toHaveBeenCalled();
  });
});
