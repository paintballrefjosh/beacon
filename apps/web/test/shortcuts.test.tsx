import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cueFocus } from '../src/state/cue-focus.js';
import { fixtureSelection } from '../src/state/selection.js';
import { resetShortcutStores, shortcutStoreFor } from '../src/state/shortcut-registry.js';
import { GlobalShortcuts, shortcutFor } from '../src/state/shortcuts.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

function key(init: KeyboardEventInit, target: Element = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

describe('shortcutFor', () => {
  const press = (init: KeyboardEventInit, target?: Element) => {
    let result: ReturnType<typeof shortcutFor> = null;
    const listener = (event: KeyboardEvent) => (result = shortcutFor(event));
    document.addEventListener('keydown', listener, { once: true });
    key(init, target);
    return result;
  };

  afterEach(() => (document.body.innerHTML = ''));

  it('maps Space, Shift+Space and Escape', () => {
    expect(press({ code: 'Space', key: ' ' })).toBe('go');
    expect(press({ code: 'Space', key: ' ', shiftKey: true })).toBe('back');
    expect(press({ key: 'Escape' })).toBe('clearSelection');
    expect(press({ code: 'KeyP', key: 'p' })).toBe('pause');
    expect(press({ code: 'KeyP', key: 'p', ctrlKey: true })).toBeNull();
    expect(press({ key: 'Backspace' })).toBeNull();
    expect(press({ key: 'b' })).toBeNull();
  });

  it('stays out of the way of typing, widgets, dialogs and modifiers', () => {
    const input = document.body.appendChild(document.createElement('input'));
    const button = document.body.appendChild(document.createElement('button'));
    const slider = document.body.appendChild(document.createElement('div'));
    slider.setAttribute('role', 'slider');
    expect(press({ code: 'Space', key: ' ' }, input)).toBeNull();
    expect(press({ code: 'Space', key: ' ' }, button)).toBeNull();
    expect(press({ code: 'Space', key: ' ' }, slider)).toBeNull();
    expect(press({ code: 'KeyP', key: 'p' }, input)).toBeNull();
    expect(press({ code: 'Space', key: ' ', ctrlKey: true })).toBeNull();
    expect(press({ code: 'Space', key: ' ', repeat: true })).toBeNull();
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    expect(press({ code: 'Space', key: ' ' })).toBeNull();
    expect(press({ key: 'Escape' })).toBeNull();
  });

  it('is not blocked by a list that sits in a panel, only by a key press inside it', () => {
    const list = document.body.appendChild(document.createElement('div'));
    list.setAttribute('role', 'listbox');
    const option = list.appendChild(document.createElement('div'));
    option.setAttribute('role', 'option');
    // Escape on the page (the Patch panel next to the Add Fixtures results) still deselects.
    expect(press({ key: 'Escape' })).toBe('clearSelection');
    expect(press({ code: 'Space', key: ' ' })).toBe('go');
    // Inside the list, the list owns its keys.
    expect(press({ key: 'Escape' }, option)).toBeNull();
  });
});

/** Appears once the effects of everything before it have run (so the shortcuts are listening). */
function Ready() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready ? <span>Ready</span> : null;
}

describe('GlobalShortcuts', () => {
  beforeEach(() => {
    resetShortcutStores();
    cueFocus.clear();
    fixtureSelection.clear();
  });

  function setup(role: 'admin' | 'operator' = 'operator') {
    const program = new FakeProgram();
    const list = makeCuelist(1, 'Worship', (id) => [makeCue(id, '1')]);
    program.cuelists = [list];
    renderProgram(
      <>
        <GlobalShortcuts />
        <button type="button">A button</button>
        <input aria-label="Type here" />
        <Ready />
      </>,
      { program, role },
    );
    return { program, list };
  }

  it('Space runs GO and Shift+Space Back on the focused cuelist', async () => {
    const { program, list } = setup();
    await screen.findByText('Ready');
    key({ code: 'Space', key: ' ' });
    expect(program.callsOf('cuelist.go')).toHaveLength(0); // nothing focused yet
    cueFocus.focusCuelist(list.id);
    const go = key({ code: 'Space', key: ' ' });
    expect(go.defaultPrevented).toBe(true);
    key({ code: 'Space', key: ' ', shiftKey: true });
    await waitFor(() => expect(program.calls).toHaveLength(2), { timeout: 5000 });
    expect(program.calls).toEqual([
      { name: 'cuelist.go', input: { cuelistId: list.id } },
      { name: 'cuelist.back', input: { cuelistId: list.id } },
    ]);
  });

  it('P pauses or resumes the cuelist GO acts on, and not while typing', async () => {
    const { program, list } = setup();
    await screen.findByText('Ready');
    const input = screen.getByLabelText('Type here');
    cueFocus.focusCuelist(list.id);
    fireEvent.keyDown(input, { code: 'KeyP', key: 'p' });
    key({ code: 'KeyP', key: 'p' });
    await waitFor(() => expect(program.calls).toHaveLength(1), { timeout: 5000 });
    expect(program.calls).toEqual([{ name: 'cuelist.pause', input: { cuelistId: list.id } }]);
  });

  it('does not fire while typing or on a focused button', async () => {
    const { program, list } = setup();
    cueFocus.focusCuelist(list.id);
    await screen.findByText('Ready');
    const input = screen.getByLabelText('Type here');
    fireEvent.keyDown(input, { code: 'Space', key: ' ' });
    fireEvent.keyDown(screen.getByText('A button'), { code: 'Space', key: ' ' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(program.calls).toHaveLength(0);
  });

  it('Escape clears the selection', async () => {
    setup('admin');
    await screen.findByText('Ready');
    fixtureSelection.set(['a', 'b']);
    key({ key: 'Escape' });
    expect(fixtureSelection.get()).toEqual([]);
  });

  it('follows a rebinding: the new key works and the old one stops', async () => {
    const { program, list } = setup();
    cueFocus.focusCuelist(list.id);
    await screen.findByText('Ready');
    act(() => shortcutStoreFor('user-operator').assign('go', 'G'));
    key({ code: 'Space', key: ' ' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(program.calls).toHaveLength(0);
    key({ code: 'KeyG', key: 'g' });
    await waitFor(() => expect(program.callsOf('cuelist.go')).toHaveLength(1), { timeout: 5000 });
  });

  it('runs Release and Blackout only when the user binds them', async () => {
    const { program, list } = setup();
    cueFocus.focusCuelist(list.id);
    await screen.findByText('Ready');
    key({ code: 'KeyR', key: 'r' });
    key({ code: 'KeyB', key: 'b' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(program.calls).toHaveLength(0);
    const store = shortcutStoreFor('user-operator');
    act(() => store.assign('release', 'R'));
    act(() => store.assign('blackout', 'B'));
    key({ code: 'KeyR', key: 'r' });
    key({ code: 'KeyB', key: 'b' });
    await waitFor(() => expect(program.calls).toHaveLength(2), { timeout: 5000 });
    expect(program.callsOf('cuelist.release')[0]?.input).toEqual({ cuelistId: list.id });
    expect(program.callsOf('master.blackout.toggle')[0]?.input).toEqual({ on: true });
  });

  it('ignores a held key', async () => {
    const { program, list } = setup();
    cueFocus.focusCuelist(list.id);
    await screen.findByText('Ready');
    key({ code: 'Space', key: ' ', repeat: true });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(program.calls).toHaveLength(0);
  });
});
