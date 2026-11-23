import type { SerializedDockview } from 'dockview-react';
import { describe, expect, it } from 'vitest';
import { LocalStorageLayoutStore, parseStoredLayouts } from '../src/workspace/layout-store.js';
import type {
  KeyValueStorage,
  LayoutDocument,
  LayoutSnapshot,
} from '../src/workspace/layout-store.js';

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

function snapshot(label: string): LayoutSnapshot {
  return {
    dockview: { grid: { label }, panels: {} } as unknown as SerializedDockview,
    popouts: [],
    savedAt: '2026-11-16T10:00:00.000Z',
  };
}

/** The working layout as stored since pages: a document with one snapshot as the Custom page. */
function doc(label: string): LayoutDocument {
  return { version: 2, pages: { custom: snapshot(label) }, activePage: 'custom' };
}

describe('LocalStorageLayoutStore', () => {
  it('returns empty layouts for a new user', async () => {
    const store = new LocalStorageLayoutStore(new MemoryStorage());
    expect(await store.load('u1')).toEqual({ version: 2, current: null, named: {} });
  });

  it('keeps the working layout and named layouts per user', async () => {
    const storage = new MemoryStorage();
    const store = new LocalStorageLayoutStore(storage);
    await store.saveCurrent('u1', doc('working'));
    await store.saveNamed('u1', 'Service', snapshot('service'));
    await store.saveNamed('u1', 'Programming', snapshot('programming'));
    await store.saveCurrent('u2', doc('other user'));

    const u1 = await store.load('u1');
    expect(u1.current).toEqual(doc('working'));
    expect(Object.keys(u1.named).sort()).toEqual(['Programming', 'Service']);
    expect((await store.load('u2')).current).toEqual(doc('other user'));
    expect((await store.load('u2')).named).toEqual({});
    // One storage key per user id.
    expect([...storage.data.keys()].sort()).toEqual([
      'beacon.layouts.v1.u1',
      'beacon.layouts.v1.u2',
    ]);
  });

  it('overwrites a named layout, deletes it, and clears the working layout', async () => {
    const store = new LocalStorageLayoutStore(new MemoryStorage());
    await store.saveNamed('u1', 'Service', snapshot('one'));
    await store.saveNamed('u1', 'Service', snapshot('two'));
    await store.saveCurrent('u1', doc('working'));
    expect((await store.load('u1')).named['Service']).toEqual(snapshot('two'));

    await store.clearCurrent('u1');
    expect((await store.load('u1')).current).toBeNull();
    expect((await store.load('u1')).named['Service']).toBeDefined();

    await store.deleteNamed('u1', 'Service');
    expect((await store.load('u1')).named).toEqual({});
  });

  it('survives corrupt or foreign data without throwing', async () => {
    const storage = new MemoryStorage();
    storage.setItem('beacon.layouts.v1.u1', '{not json');
    const store = new LocalStorageLayoutStore(storage);
    expect(await store.load('u1')).toEqual({ version: 2, current: null, named: {} });

    storage.setItem(
      'beacon.layouts.v1.u2',
      JSON.stringify({
        version: 1,
        current: { nope: true },
        named: { Good: snapshot('good'), Bad: 'x' },
      }),
    );
    const loaded = await store.load('u2');
    expect(loaded.current).toBeNull();
    expect(Object.keys(loaded.named)).toEqual(['Good']);
  });

  it('copes with storage that throws (blocked storage)', async () => {
    const broken: KeyValueStorage = {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
      removeItem() {
        throw new Error('blocked');
      },
    };
    const store = new LocalStorageLayoutStore(broken);
    await expect(store.saveCurrent('u1', doc('x'))).resolves.toBeUndefined();
    expect((await store.load('u1')).current).toBeNull();
  });

  it('parseStoredLayouts rejects other versions', () => {
    expect(
      parseStoredLayouts(JSON.stringify({ version: 3, current: null, named: {} })).named,
    ).toEqual({});
    expect(parseStoredLayouts(null).current).toBeNull();
  });
});
