import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BINDINGS,
  ShortcutStore,
  actionForEvent,
  bindingFromEvent,
  bindingParts,
  findConflicts,
  matchesBinding,
  parseBinding,
  parseOverrides,
  resolveBindings,
  validateBinding,
} from '../src/state/shortcut-registry.js';

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

const press = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init);

describe('binding strings', () => {
  it('parses modifiers and keys', () => {
    expect(parseBinding('Shift+Space')).toMatchObject({ shift: true, key: 'Space', ctrl: false });
    expect(parseBinding('Mod+Shift+z')).toMatchObject({ mod: true, shift: true, key: 'Z' });
    expect(parseBinding('Ctrl')).toBeNull();
    expect(parseBinding('')).toBeNull();
  });

  it('matches exact modifiers only', () => {
    expect(matchesBinding(press({ code: 'Space', key: ' ' }), 'Space')).toBe(true);
    expect(matchesBinding(press({ code: 'Space', key: ' ', shiftKey: true }), 'Space')).toBe(false);
    expect(matchesBinding(press({ code: 'Space', key: ' ', shiftKey: true }), 'Shift+Space')).toBe(
      true,
    );
    expect(matchesBinding(press({ key: 'Escape' }), 'Escape')).toBe(true);
    expect(matchesBinding(press({ code: 'KeyZ', key: 'z', ctrlKey: true }), 'Mod+Z')).toBe(true);
    expect(matchesBinding(press({ code: 'KeyZ', key: 'z', metaKey: true }), 'Mod+Z')).toBe(true);
    expect(matchesBinding(press({ code: 'KeyZ', key: 'z' }), 'Mod+Z')).toBe(false);
    // Events without a physical code (synthetic) fall back to the key value.
    expect(matchesBinding(press({ key: 'z', ctrlKey: true }), 'Mod+Z')).toBe(true);
  });

  it('spells a key press as a binding', () => {
    expect(bindingFromEvent(press({ code: 'Space', key: ' ', shiftKey: true }))).toBe(
      'Shift+Space',
    );
    expect(bindingFromEvent(press({ code: 'KeyH', key: 'h' }))).toBe('H');
    expect(bindingFromEvent(press({ key: 'Shift', shiftKey: true }))).toBeNull();
    expect(bindingParts('Mod+Shift+Z')).toContain('Shift');
  });
});

describe('defaults and actions', () => {
  it('binds Space, Shift+Space and Escape and leaves the risky actions unbound', () => {
    expect(DEFAULT_BINDINGS.go).toEqual(['Space']);
    expect(DEFAULT_BINDINGS.back).toEqual(['Shift+Space']);
    expect(DEFAULT_BINDINGS.clearSelection).toEqual(['Escape']);
    expect(DEFAULT_BINDINGS.pause).toEqual(['P']);
    expect(DEFAULT_BINDINGS.release).toEqual([]);
    expect(DEFAULT_BINDINGS.blackout).toEqual([]);
    expect(DEFAULT_BINDINGS.highlight).toEqual([]);
  });

  it('looks an action up by scope', () => {
    const undo = press({ code: 'KeyZ', key: 'z', ctrlKey: true });
    expect(actionForEvent(undo, DEFAULT_BINDINGS, 'panel')).toBe('undo');
    expect(actionForEvent(undo, DEFAULT_BINDINGS, 'global')).toBeNull();
    const redo = press({ code: 'KeyY', key: 'y', ctrlKey: true });
    expect(actionForEvent(redo, DEFAULT_BINDINGS, 'panel')).toBe('redo');
  });
});

describe('conflicts and validation', () => {
  it('finds other actions that use a binding, treating Mod and Ctrl alike', () => {
    expect(findConflicts(DEFAULT_BINDINGS, 'release', 'Space')).toEqual(['go']);
    expect(findConflicts(DEFAULT_BINDINGS, 'go', 'Space')).toEqual([]);
    expect(findConflicts(DEFAULT_BINDINGS, 'highlight', 'Ctrl+Z')).toEqual(['undo']);
    expect(findConflicts(DEFAULT_BINDINGS, 'highlight', 'H')).toEqual([]);
  });

  it('refuses keys the browser keeps', () => {
    expect(validateBinding('Ctrl+W')).toBe('shortcuts.errors.reserved');
    expect(validateBinding('Tab')).toBe('shortcuts.errors.reserved');
    expect(validateBinding('Enter')).toBe('shortcuts.errors.reserved');
    expect(validateBinding('H')).toBeNull();
    expect(validateBinding('Shift+Space')).toBeNull();
  });
});

describe('ShortcutStore', () => {
  let storage: ReturnType<typeof memoryStorage>;
  beforeEach(() => {
    storage = memoryStorage();
  });

  it('rebinds, persists per user and restores defaults', () => {
    const store = new ShortcutStore('u1', storage);
    expect(store.get().go).toEqual(['Space']);
    store.assign('go', 'G');
    expect(store.get().go).toEqual(['G']);
    expect(store.isCustom('go')).toBe(true);
    expect(JSON.parse(storage.data.get('beacon.shortcuts.v1.u1') ?? '{}')).toEqual({ go: ['G'] });
    // Another user is unaffected; the same user gets it back after a reload.
    expect(new ShortcutStore('u2', storage).get().go).toEqual(['Space']);
    expect(new ShortcutStore('u1', storage).get().go).toEqual(['G']);
    store.reset('go');
    expect(store.get().go).toEqual(['Space']);
    expect(storage.data.size).toBe(0);
  });

  it('moves a key from the action that had it when told to', () => {
    const store = new ShortcutStore('u1', storage);
    store.assign('release', 'Space', ['go']);
    expect(store.get().release).toEqual(['Space']);
    expect(store.get().go).toEqual([]);
    store.resetAll();
    expect(store.get().go).toEqual(['Space']);
    expect(store.get().release).toEqual([]);
  });

  it('can unbind an action and notifies subscribers', () => {
    const store = new ShortcutStore('u1', storage);
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.set('back', []);
    expect(store.get().back).toEqual([]);
    off();
    store.set('back', ['Shift+Space']);
    expect(calls).toBe(1);
    expect(store.isCustom('back')).toBe(false);
  });

  it('gives saved settings the new Pause key, unless the user uses P for something else', () => {
    storage.setItem('beacon.shortcuts.v1.u1', JSON.stringify({ go: ['G'] }));
    expect(new ShortcutStore('u1', storage).get().pause).toEqual(['P']);
    storage.setItem('beacon.shortcuts.v1.u2', JSON.stringify({ blackout: ['P'] }));
    const taken = new ShortcutStore('u2', storage);
    expect(taken.get().blackout).toEqual(['P']);
    expect(taken.get().pause).toEqual([]);
    expect(actionForEvent(press({ code: 'KeyP', key: 'p' }), taken.get(), 'global')).toBe(
      'blackout',
    );
    // Freeing the key gives Pause its default back.
    taken.reset('blackout');
    expect(taken.get().pause).toEqual(['P']);
  });

  it('ignores corrupt stored data', () => {
    expect(parseOverrides('not json')).toEqual({});
    expect(parseOverrides('{"go": "x", "nope": ["A"], "back": ["", "Q"]}')).toEqual({
      back: ['Q'],
    });
    expect(resolveBindings({}).go).toEqual(['Space']);
  });
});
