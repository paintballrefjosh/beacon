import { cuelistBack, cuelistGo } from '@beacon/core';
import { useEffect, useRef } from 'react';
import { useLiveCommand } from '../api/live-command.js';
import { useCan } from '../api/session.js';
import { cueFocus } from './cue-focus.js';
import { fixtureSelection } from './selection.js';

/**
 * Global keyboard shortcuts (documented in the Programmer and Playback panels as
 * `shortcuts.help`). They never fire while typing, while a button, slider or other widget has
 * focus (so Space keeps meaning "press" there), or while a dialog or menu is open.
 *
 *  - Space        GO on the focused cuelist (the one picked in Cuelists / Cue Sheet / Playback)
 *  - Shift+Space  Back on the focused cuelist
 *  - Escape       clear the fixture selection
 *
 * There is deliberately no key for Release All, blackout or Backspace: those are one wrong
 * key away from a dark stage. The mapping is fixed for now; SPEC §10.1 makes it configurable
 * later.
 */
export type ShortcutAction = 'go' | 'back' | 'clearSelection';

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
const WIDGETS = 'button, a[href], [role="button"], [role="slider"], [role="application"], summary';
const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** Which action a key press means, or `null` when it is not ours or must be left alone. */
export function shortcutFor(event: KeyboardEvent): ShortcutAction | null {
  if (event.defaultPrevented || event.repeat) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(EDITABLE)) return null;
  if ((target?.ownerDocument ?? document).querySelector(OVERLAYS)) return null;
  if (event.key === 'Escape') return 'clearSelection';
  if (event.code === 'Space' || event.key === ' ') {
    if (target?.closest(WIDGETS)) return null;
    return event.shiftKey ? 'back' : 'go';
  }
  return null;
}

/** Mount once in the workspace; renders nothing. */
export function GlobalShortcuts() {
  const can = useCan();
  const canRun = can('playback.run');
  const run = useLiveCommand();
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = shortcutFor(event);
      if (!action) return;
      if (action === 'clearSelection') {
        if (fixtureSelection.get().length > 0) {
          event.preventDefault();
          fixtureSelection.clear();
        }
        return;
      }
      const cuelistId = cueFocus.get().cuelistId;
      if (!canRun || !cuelistId) return;
      event.preventDefault();
      void runRef.current(action === 'go' ? cuelistGo : cuelistBack, { cuelistId });
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [canRun]);

  return null;
}
