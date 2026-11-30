import { useSyncExternalStore } from 'react';
import type { TranslationKey } from '../i18n/index.js';

/**
 * The keyboard shortcut registry (SPEC §10.1 "configurable shortcuts"): the actions that can
 * be bound to a key, their defaults, matching, conflict detection and per-user storage.
 *
 * A binding is a string such as `Space`, `Shift+Space`, `Escape`, `Mod+Z` or `H`:
 * zero or more modifiers (`Ctrl`, `Alt`, `Shift`, `Meta`, or `Mod` = Ctrl or Cmd) then one key.
 * Letters are written upper case and match the physical letter key.
 */

export const SHORTCUT_ACTIONS = [
  'go',
  'back',
  'pause',
  'release',
  'clearSelection',
  'undo',
  'redo',
  'highlight',
  'blackout',
  'tapTempo',
  'copyFixtures',
  'pasteFixtures',
  'layoutUndo',
  'layoutRedo',
  'pagePatch',
  'page2d',
  'page3d',
  'pageConsoles',
  'pageCustom',
] as const;
export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number];

export interface ShortcutDefinition {
  action: ShortcutAction;
  labelKey: TranslationKey;
  hintKey: TranslationKey;
  /** Bindings used until the user picks their own. Empty = unbound by default. */
  defaults: readonly string[];
  /**
   * `global`: works anywhere in the workspace. `panel`: only while focus is inside a
   * programming panel (undo/redo), so it never fights the browser's text undo elsewhere.
   * `workspace`: handled by the workspace shell itself (undo/redo of the panel layout), so the
   * global playback shortcuts never see it.
   */
  scope: 'global' | 'panel' | 'workspace';
}

/**
 * Release, Highlight and Blackout have no default key on purpose: they are one wrong key away
 * from a dark stage or a lost look. Users who want them can bind them in the Shortcuts dialog.
 */
export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  {
    action: 'go',
    labelKey: 'shortcuts.actions.go',
    hintKey: 'shortcuts.hints.go',
    defaults: ['Space'],
    scope: 'global',
  },
  {
    action: 'back',
    labelKey: 'shortcuts.actions.back',
    hintKey: 'shortcuts.hints.back',
    defaults: ['Shift+Space'],
    scope: 'global',
  },
  {
    action: 'pause',
    labelKey: 'shortcuts.actions.pause',
    hintKey: 'shortcuts.hints.pause',
    defaults: ['P'],
    scope: 'global',
  },
  {
    action: 'release',
    labelKey: 'shortcuts.actions.release',
    hintKey: 'shortcuts.hints.release',
    defaults: [],
    scope: 'global',
  },
  {
    action: 'clearSelection',
    labelKey: 'shortcuts.actions.clearSelection',
    hintKey: 'shortcuts.hints.clearSelection',
    defaults: ['Escape'],
    scope: 'global',
  },
  {
    action: 'undo',
    labelKey: 'shortcuts.actions.undo',
    hintKey: 'shortcuts.hints.undo',
    defaults: ['Mod+Z'],
    scope: 'panel',
  },
  {
    action: 'redo',
    labelKey: 'shortcuts.actions.redo',
    hintKey: 'shortcuts.hints.redo',
    defaults: ['Mod+Shift+Z', 'Mod+Y'],
    scope: 'panel',
  },
  {
    action: 'highlight',
    labelKey: 'shortcuts.actions.highlight',
    hintKey: 'shortcuts.hints.highlight',
    defaults: [],
    scope: 'global',
  },
  {
    action: 'blackout',
    labelKey: 'shortcuts.actions.blackout',
    hintKey: 'shortcuts.hints.blackout',
    defaults: [],
    scope: 'global',
  },
  // Tap tempo is safe to leave on a letter key: one tap never changes the tempo (the server
  // needs two taps for an interval), and a shortcut never fires while typing.
  {
    action: 'tapTempo',
    labelKey: 'shortcuts.actions.tapTempo',
    hintKey: 'shortcuts.hints.tapTempo',
    defaults: ['T'],
    scope: 'global',
  },
  // Copy and paste of fixture settings between cues and Live. In the cue sheet with cues
  // selected the same keys copy and paste cues (the cue sheet handles them first).
  {
    action: 'copyFixtures',
    labelKey: 'shortcuts.actions.copyFixtures',
    hintKey: 'shortcuts.hints.copyFixtures',
    defaults: ['Mod+C'],
    scope: 'global',
  },
  {
    action: 'pasteFixtures',
    labelKey: 'shortcuts.actions.pasteFixtures',
    hintKey: 'shortcuts.hints.pasteFixtures',
    defaults: ['Mod+V'],
    scope: 'global',
  },
  // Undo/redo of the panel layout (add, close, move, resize...). Ctrl+Z / Ctrl+Y stay with the
  // show data (undo of cues, patch edits...), so the layout uses the same keys plus Alt.
  {
    action: 'layoutUndo',
    labelKey: 'shortcuts.actions.layoutUndo',
    hintKey: 'shortcuts.hints.layoutUndo',
    defaults: ['Mod+Alt+Z'],
    scope: 'workspace',
  },
  {
    action: 'layoutRedo',
    labelKey: 'shortcuts.actions.layoutRedo',
    hintKey: 'shortcuts.hints.layoutRedo',
    defaults: ['Mod+Alt+Shift+Z', 'Mod+Alt+Y'],
    scope: 'workspace',
  },
  // The workspace pages. Ctrl+1..5 would be nicer, but browsers keep Ctrl+digit for their own
  // tabs and never hand it to a page, so the pages use the layout shortcuts' Ctrl+Alt.
  ...(
    [
      ['pagePatch', '1'],
      ['page2d', '2'],
      ['page3d', '3'],
      ['pageConsoles', '4'],
      ['pageCustom', '5'],
    ] as const
  ).map(([action, digit]): ShortcutDefinition => ({
    action,
    labelKey: `shortcuts.actions.${action}`,
    hintKey: `shortcuts.hints.${action}`,
    defaults: [`Mod+Alt+${digit}`],
    scope: 'workspace',
  })),
];

const BY_ACTION: ReadonlyMap<ShortcutAction, ShortcutDefinition> = new Map(
  SHORTCUT_DEFINITIONS.map((definition) => [definition.action, definition]),
);

export function shortcutDefinition(action: ShortcutAction): ShortcutDefinition {
  const definition = BY_ACTION.get(action);
  if (!definition) throw new Error(`Unknown shortcut action "${action}"`);
  return definition;
}

/** Effective bindings (defaults with the user's changes) per action. */
export type ShortcutBindings = Readonly<Record<ShortcutAction, readonly string[]>>;

export const DEFAULT_BINDINGS: ShortcutBindings = Object.freeze(
  Object.fromEntries(
    SHORTCUT_DEFINITIONS.map((definition) => [definition.action, definition.defaults]),
  ) as Record<ShortcutAction, readonly string[]>,
);

// ---- binding strings ----------------------------------------------------------------------

export interface ParsedBinding {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** Ctrl or Cmd, whichever the platform uses. */
  mod: boolean;
  key: string;
}

const MODIFIERS = ['Mod', 'Ctrl', 'Alt', 'Shift', 'Meta'] as const;

/** Parse a binding string; `null` when it has no key. */
export function parseBinding(binding: string): ParsedBinding | null {
  const parts = binding.split('+');
  const key = parts.pop();
  if (!key || (MODIFIERS as readonly string[]).includes(key)) return null;
  const mods = new Set(parts);
  return {
    ctrl: mods.has('Ctrl'),
    alt: mods.has('Alt'),
    shift: mods.has('Shift'),
    meta: mods.has('Meta'),
    mod: mods.has('Mod'),
    key: key.length === 1 ? key.toUpperCase() : key,
  };
}

/** Canonical text of a parsed binding (modifier order Mod, Ctrl, Alt, Shift, Meta). */
export function formatBindingKey(parsed: ParsedBinding): string {
  return [
    parsed.mod ? 'Mod' : null,
    parsed.ctrl ? 'Ctrl' : null,
    parsed.alt ? 'Alt' : null,
    parsed.shift ? 'Shift' : null,
    parsed.meta ? 'Meta' : null,
    parsed.key,
  ]
    .filter((part): part is string => part !== null)
    .join('+');
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'OS']);

/** The key name of a keyboard event: the physical letter/digit, else `event.key`. */
export function keyNameOf(event: Pick<KeyboardEvent, 'key' | 'code'>): string | null {
  if (event.code === 'Space' || event.key === ' ') return 'Space';
  const letter = /^Key([A-Z])$/.exec(event.code);
  if (letter?.[1]) return letter[1];
  const digit = /^Digit(\d)$/.exec(event.code);
  if (digit?.[1]) return digit[1];
  if (!event.key || event.key === 'Unidentified' || MODIFIER_KEYS.has(event.key)) return null;
  return event.key.length === 1 ? event.key.toUpperCase() : event.key;
}

/** The binding string a key press spells (used when the user records a new shortcut). */
export function bindingFromEvent(event: KeyboardEvent): string | null {
  const key = keyNameOf(event);
  if (!key) return null;
  return formatBindingKey({
    mod: false,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
    meta: event.metaKey,
    key,
  });
}

/** Does this key press spell the binding? Modifiers must match exactly. */
export function matchesBinding(event: KeyboardEvent, binding: string): boolean {
  const parsed = parseBinding(binding);
  if (!parsed) return false;
  if (keyNameOf(event) !== parsed.key) return false;
  if (event.altKey !== parsed.alt || event.shiftKey !== parsed.shift) return false;
  if (parsed.mod) {
    // Ctrl or Cmd, but then not also the other kind.
    return (event.ctrlKey || event.metaKey) && event.ctrlKey !== event.metaKey;
  }
  return event.ctrlKey === parsed.ctrl && event.metaKey === parsed.meta;
}

/** The action a key press means under `bindings`, among actions of `scope`. */
export function actionForEvent(
  event: KeyboardEvent,
  bindings: ShortcutBindings,
  scope: ShortcutDefinition['scope'],
): ShortcutAction | null {
  for (const definition of SHORTCUT_DEFINITIONS) {
    if (definition.scope !== scope) continue;
    if (bindings[definition.action].some((binding) => matchesBinding(event, binding))) {
      return definition.action;
    }
  }
  return null;
}

/** Normalise for comparison: `Mod` and `Ctrl` collide (the same physical shortcut). */
function comparable(binding: string): string | null {
  const parsed = parseBinding(binding);
  if (!parsed) return null;
  return formatBindingKey({ ...parsed, ctrl: parsed.ctrl || parsed.mod, mod: false });
}

/** Other actions that already use `binding` (or a binding that collides with it). */
export function findConflicts(
  bindings: ShortcutBindings,
  action: ShortcutAction,
  binding: string,
): ShortcutAction[] {
  const wanted = comparable(binding);
  if (wanted === null) return [];
  return SHORTCUT_ACTIONS.filter(
    (other) =>
      other !== action && bindings[other].some((existing) => comparable(existing) === wanted),
  );
}

/** Shortcuts that browsers (or the OS) keep for themselves: refuse them. */
const RESERVED = new Set([
  'Ctrl+W',
  'Ctrl+T',
  'Ctrl+N',
  'Ctrl+R',
  'Ctrl+L',
  'Ctrl+Q',
  'Ctrl+Tab',
  'Alt+F4',
  'F5',
  'F11',
  'F12',
]);

/** Why a binding cannot be used, as an i18n key, or `null` when it is fine. */
export function validateBinding(binding: string): TranslationKey | null {
  const parsed = parseBinding(binding);
  if (!parsed) return 'shortcuts.errors.invalid';
  const bare = !parsed.ctrl && !parsed.alt && !parsed.meta && !parsed.mod;
  if (parsed.key === 'Tab' || (bare && parsed.key === 'Enter')) return 'shortcuts.errors.reserved';
  const text = comparable(binding);
  if (text !== null && RESERVED.has(text)) return 'shortcuts.errors.reserved';
  return null;
}

// ---- per-user storage ---------------------------------------------------------------------

type Overrides = Partial<Record<ShortcutAction, string[]>>;
type Listener = () => void;

const STORAGE_PREFIX = 'beacon.shortcuts.v1.';

function isAction(value: string): value is ShortcutAction {
  return (SHORTCUT_ACTIONS as readonly string[]).includes(value);
}

/** Parse stored overrides defensively; anything odd is ignored. */
export function parseOverrides(text: string | null): Overrides {
  if (!text) return {};
  try {
    const raw = JSON.parse(text) as unknown;
    if (typeof raw !== 'object' || raw === null) return {};
    const result: Overrides = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!isAction(key) || !Array.isArray(value)) continue;
      const list = value.filter(
        (item): item is string => typeof item === 'string' && parseBinding(item) !== null,
      );
      result[key] = list;
    }
    return result;
  } catch {
    return {};
  }
}

/**
 * The effective bindings. A key the user chose beats another action's default: someone who had
 * bound P to something else before Pause got P as its default keeps their key, and Pause stays
 * unbound for them instead of two actions sharing it.
 */
export function resolveBindings(overrides: Overrides): ShortcutBindings {
  const chosen = new Set(
    Object.values(overrides)
      .flat()
      .map((binding) => comparable(binding)),
  );
  const entries = SHORTCUT_ACTIONS.map((action) => [
    action,
    overrides[action] ??
      shortcutDefinition(action).defaults.filter((binding) => !chosen.has(comparable(binding))),
  ]);
  return Object.freeze(Object.fromEntries(entries) as Record<ShortcutAction, readonly string[]>);
}

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** One user's shortcut settings. Subscribe with {@link useShortcutBindings}. */
export class ShortcutStore {
  readonly #key: string;
  readonly #storage: KeyValueStorage | null;
  readonly #listeners = new Set<Listener>();
  #overrides: Overrides;
  #bindings: ShortcutBindings;

  constructor(userId: string, storage?: KeyValueStorage | null) {
    this.#key = STORAGE_PREFIX + userId;
    this.#storage = storage === undefined ? ShortcutStore.#defaultStorage() : storage;
    try {
      this.#overrides = parseOverrides(this.#storage?.getItem(this.#key) ?? null);
    } catch {
      this.#overrides = {};
    }
    this.#bindings = resolveBindings(this.#overrides);
  }

  static #defaultStorage(): KeyValueStorage | null {
    try {
      return globalThis.localStorage;
    } catch {
      return null;
    }
  }

  readonly get = (): ShortcutBindings => this.#bindings;

  readonly subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #commit(overrides: Overrides): void {
    this.#overrides = overrides;
    this.#bindings = resolveBindings(overrides);
    try {
      if (Object.keys(overrides).length === 0) this.#storage?.removeItem(this.#key);
      else this.#storage?.setItem(this.#key, JSON.stringify(overrides));
    } catch {
      // storage full or blocked: the change lasts until the page reloads
    }
    for (const listener of this.#listeners) listener();
  }

  /** Bind `action` to exactly these keys (empty = unbound). */
  set(action: ShortcutAction, bindings: readonly string[]): void {
    const defaults = shortcutDefinition(action).defaults;
    const same = bindings.length === defaults.length && bindings.every((b, i) => b === defaults[i]);
    const next = { ...this.#overrides };
    if (same) delete next[action];
    else next[action] = [...bindings];
    this.#commit(next);
  }

  /** Bind `action` to `binding`, unbinding it from `displace` actions that used it. */
  assign(action: ShortcutAction, binding: string, displace: readonly ShortcutAction[] = []): void {
    const next = { ...this.#overrides };
    const wanted = comparable(binding);
    for (const other of displace) {
      const kept = this.#bindings[other].filter((existing) => comparable(existing) !== wanted);
      next[other] = [...kept];
    }
    next[action] = [binding];
    this.#commit(this.#pruned(next));
  }

  /** Drop overrides that equal the defaults. */
  #pruned(overrides: Overrides): Overrides {
    const result: Overrides = {};
    for (const action of SHORTCUT_ACTIONS) {
      const value = overrides[action];
      if (!value) continue;
      const defaults = shortcutDefinition(action).defaults;
      if (value.length === defaults.length && value.every((b, i) => b === defaults[i])) continue;
      result[action] = value;
    }
    return result;
  }

  reset(action: ShortcutAction): void {
    const next = { ...this.#overrides };
    delete next[action];
    this.#commit(next);
  }

  resetAll(): void {
    this.#commit({});
  }

  isCustom(action: ShortcutAction): boolean {
    return this.#overrides[action] !== undefined;
  }
}

const stores = new Map<string, ShortcutStore>();

/** The shared store of a user (created on first use, one per user id). */
export function shortcutStoreFor(userId: string): ShortcutStore {
  let store = stores.get(userId);
  if (!store) {
    store = new ShortcutStore(userId);
    stores.set(userId, store);
  }
  return store;
}

/** Forget cached stores (tests; a store re-reads storage when created again). */
export function resetShortcutStores(): void {
  stores.clear();
}

/** The effective bindings of a user, live. */
export function useShortcutBindings(userId: string): ShortcutBindings {
  const store = shortcutStoreFor(userId);
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

// ---- display ------------------------------------------------------------------------------

/** Is this a Mac (⌘ instead of Ctrl for `Mod`)? */
export function isApplePlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform);
}

/** The parts of a binding as keycap labels, for rendering as `<kbd>` elements. */
export function bindingParts(binding: string): string[] {
  const parsed = parseBinding(binding);
  if (!parsed) return [binding];
  const apple = isApplePlatform();
  return [
    parsed.mod ? (apple ? 'Meta' : 'Ctrl') : null,
    parsed.ctrl ? 'Ctrl' : null,
    parsed.alt ? 'Alt' : null,
    parsed.shift ? 'Shift' : null,
    parsed.meta ? 'Meta' : null,
    parsed.key,
  ].filter((part): part is string => part !== null);
}
