import {
  cuelistBack,
  cuelistPause,
  cuelistGo,
  cuelistRelease,
  masterBlackoutToggle,
  programmerHighlight,
  tempoTap,
} from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useFixtureCopyPaste } from '../api/fixture-clipboard.js';
import { useLiveCommand } from '../api/live-command.js';
import { readBlackout } from '../api/playback.js';
import { liveKeys } from '../api/live-feed.js';
import { useCan, useMe } from '../api/session.js';
import { cueFocus } from './cue-focus.js';
import { fixtureSelection } from './selection.js';
import {
  actionForEvent,
  DEFAULT_BINDINGS,
  parseBinding,
  useShortcutBindings,
} from './shortcut-registry.js';
import type { ShortcutAction, ShortcutBindings, ShortcutDefinition } from './shortcut-registry.js';

/**
 * Global keyboard shortcuts. Which key does what comes from the shortcut registry
 * (`shortcut-registry.ts`; defaults Space = GO, Shift+Space = Back, P = Pause / resume, Esc =
 * clear selection, rebindable per user in the Shortcuts dialog). The safety rules do not depend on the binding:
 * a shortcut never fires while typing, while a button, slider or other widget has focus and
 * the key is one that widget uses (Space, Enter, arrows), while a dialog or menu is open, or
 * for a held-down (repeating) key.
 *
 * Release, Highlight and Blackout have no default key: they are one wrong key away from a dark
 * stage, so they exist only for users who bind them on purpose.
 */
export type { ShortcutAction } from './shortcut-registry.js';

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
const WIDGETS = 'button, a[href], [role="button"], [role="slider"], [role="application"], summary';
const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"]';
// A listbox is often just a list inside a panel (the Add Fixtures results, the cue strip), so it
// only takes the keys of a press that happens inside it, not every key on the page.
const LISTBOX = '[role="listbox"]';

/** Keys a focused widget uses itself: a shortcut on them must not steal the key from it. */
const WIDGET_KEYS = new Set([
  'Space',
  'Enter',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/**
 * May a shortcut fire for this key press at all? False while typing, in an open dialog or
 * menu, for repeating or already handled keys, and for widget keys on a focused widget.
 */
export function shortcutsAllowed(event: KeyboardEvent, bindingKeys: readonly string[]): boolean {
  if (event.defaultPrevented || event.repeat) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(EDITABLE) || target?.closest(LISTBOX)) return false;
  if ((target?.ownerDocument ?? document).querySelector(OVERLAYS)) return false;
  const usesWidgetKey = bindingKeys.some((key) => WIDGET_KEYS.has(key));
  if (usesWidgetKey && target?.closest(WIDGETS)) return false;
  return true;
}

/**
 * Which action a key press means, or `null` when it is not ours or must be left alone.
 * `bindings` defaults to the factory bindings.
 */
export function shortcutFor(
  event: KeyboardEvent,
  bindings: ShortcutBindings = DEFAULT_BINDINGS,
  scope: ShortcutDefinition['scope'] = 'global',
): ShortcutAction | null {
  const action = actionForEvent(event, bindings, scope);
  if (!action) return null;
  const keys = bindings[action].map((binding) => parseBinding(binding)?.key ?? '');
  return shortcutsAllowed(event, keys) ? action : null;
}

/**
 * Fixture copy and paste leaves the key alone when text is selected on the page (the browser's
 * own copy). The plan's Edit layout uses the same keys for room objects, but it takes them
 * first (and stops them) only when room objects are selected, so they never get here.
 */
function fixtureShortcutLeftAlone(event: KeyboardEvent): boolean {
  const target = event.target instanceof Element ? event.target : null;
  if (event.key.toLowerCase() === 'c') {
    const selected = (target?.ownerDocument ?? document).getSelection?.()?.toString() ?? '';
    if (selected.length > 0) return true;
  }
  return false;
}

/** Mount once in the workspace; renders nothing. */
export function GlobalShortcuts() {
  const me = useMe();
  const bindings = useShortcutBindings(me.actor.id);
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const can = useCan();
  const canRun = can('playback.run');
  const canProgram = can('programmer.live');
  const run = useLiveCommand();
  const runRef = useRef(run);
  runRef.current = run;
  const queryClient = useQueryClient();
  const fixtureClip = useFixtureCopyPaste();
  const fixtureClipRef = useRef(fixtureClip);
  fixtureClipRef.current = fixtureClip;
  const canEditProgram = can('program.edit');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = shortcutFor(event, bindingsRef.current, 'global');
      if (!action) return;
      if (action === 'copyFixtures' || action === 'pasteFixtures') {
        if (!canEditProgram || fixtureShortcutLeftAlone(event)) return;
        if (action === 'copyFixtures') {
          // Copying needs fixtures: with none selected the key is left to the browser.
          if (fixtureClipRef.current.copy()) event.preventDefault();
        } else {
          event.preventDefault();
          void fixtureClipRef.current.paste();
        }
        return;
      }
      if (action === 'clearSelection') {
        if (fixtureSelection.get().length > 0) {
          event.preventDefault();
          fixtureSelection.clear();
        }
        return;
      }
      if (action === 'highlight') {
        if (!canProgram) return;
        event.preventDefault();
        const buffer = queryClient.getQueryData<{ highlight?: boolean }>(liveKeys.programmer);
        void runRef.current(programmerHighlight, { on: !(buffer?.highlight ?? false) });
        return;
      }
      if (!canRun) return;
      if (action === 'tapTempo') {
        event.preventDefault();
        void runRef.current(tempoTap, {}).then((result) => {
          // The beat phase moved with the tap: re-read it.
          if (result) void queryClient.invalidateQueries({ queryKey: liveKeys.playbackSnapshot });
        });
        return;
      }
      if (action === 'blackout') {
        event.preventDefault();
        void runRef.current(masterBlackoutToggle, { on: !(readBlackout(queryClient) ?? false) });
        return;
      }
      const cuelistId = cueFocus.get().cuelistId;
      if (!cuelistId) return;
      event.preventDefault();
      if (action === 'pause') {
        void runRef.current(cuelistPause, { cuelistId });
        return;
      }
      const command =
        action === 'go' ? cuelistGo : action === 'back' ? cuelistBack : cuelistRelease;
      void runRef.current(command, { cuelistId });
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [canRun, canProgram, canEditProgram, queryClient]);

  return null;
}
