import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetShortcutStores, shortcutStoreFor } from '../src/state/shortcut-registry.js';
import { ShortcutsDialog } from '../src/workspace/shortcuts-dialog.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

function setup() {
  resetShortcutStores();
  renderProgram(<ShortcutsDialog open onOpenChange={() => undefined} />, {
    program: new FakeProgram(),
    role: 'operator',
  });
  return shortcutStoreFor('user-operator');
}

const row = async (action: string) => {
  await screen.findByRole('list', { name: 'Shortcuts' });
  return document.querySelector(`[data-action="${action}"]`) as HTMLElement;
};

const press = (init: KeyboardEventInit) =>
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }),
    );
  });

beforeEach(() => resetShortcutStores());

describe('Shortcuts dialog', () => {
  it('lists the actions with their default keys', async () => {
    setup();
    const go = await row('go');
    expect(within(go).getByText('Space')).toBeInTheDocument();
    expect(within(await row('back')).getByText('Shift')).toBeInTheDocument();
    expect(within(await row('clearSelection')).getByText('Esc')).toBeInTheDocument();
    expect(within(await row('blackout')).getByText('Not set')).toBeInTheDocument();
  });

  it('rebinds an action to the next key pressed, and resets it', async () => {
    const user = userEvent.setup();
    const store = setup();
    const go = await row('go');
    await user.click(within(go).getByRole('button', { name: 'Change GO' }));
    expect(await within(go).findByText(/Press the new keys/)).toBeInTheDocument();
    press({ code: 'KeyG', key: 'g' });
    await waitFor(() => expect(store.get().go).toEqual(['G']));
    expect(within(go).getByText('G')).toBeInTheDocument();
    await user.click(within(go).getByRole('button', { name: 'Reset GO' }));
    expect(store.get().go).toEqual(['Space']);
  });

  it('waits for the key after a bare modifier and records the combination', async () => {
    const user = userEvent.setup();
    const store = setup();
    const release = await row('release');
    await user.click(within(release).getByRole('button', { name: 'Change Release cuelist' }));
    press({ key: 'Shift', shiftKey: true });
    expect(await within(release).findByText(/Press the new keys/)).toBeInTheDocument();
    press({ code: 'KeyR', key: 'R', shiftKey: true });
    await waitFor(() => expect(store.get().release).toEqual(['Shift+R']));
  });

  it('names the conflicting action and only moves the key after confirmation', async () => {
    const user = userEvent.setup();
    const store = setup();
    const release = await row('release');
    await user.click(within(release).getByRole('button', { name: 'Change Release cuelist' }));
    press({ code: 'Space', key: ' ' });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Space is already used by GO');
    expect(store.get().go).toEqual(['Space']);
    expect(store.get().release).toEqual([]);
    await user.click(within(alert).getByRole('button', { name: 'Use it for Release cuelist' }));
    expect(store.get().release).toEqual(['Space']);
    expect(store.get().go).toEqual([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('can cancel a conflict without changing anything', async () => {
    const user = userEvent.setup();
    const store = setup();
    const release = await row('release');
    await user.click(within(release).getByRole('button', { name: 'Change Release cuelist' }));
    press({ code: 'Space', key: ' ' });
    const alert = await screen.findByRole('alert');
    await user.click(within(alert).getByRole('button', { name: 'Cancel' }));
    expect(store.get().go).toEqual(['Space']);
    expect(store.get().release).toEqual([]);
  });

  it('refuses keys the browser keeps', async () => {
    const user = userEvent.setup();
    const store = setup();
    const go = await row('go');
    await user.click(within(go).getByRole('button', { name: 'Change GO' }));
    press({ code: 'KeyW', key: 'w', ctrlKey: true });
    expect(await screen.findByRole('alert')).toHaveTextContent(/browser keeps that shortcut/);
    expect(store.get().go).toEqual(['Space']);
  });

  it('Esc cancels the capture and keeps the dialog open', async () => {
    const user = userEvent.setup();
    const store = setup();
    const go = await row('go');
    await user.click(within(go).getByRole('button', { name: 'Change GO' }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(within(go).queryByText(/Press the new keys/)).toBeNull());
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(store.get().go).toEqual(['Space']);
  });

  it('clears one action and resets everything', async () => {
    const user = userEvent.setup();
    const store = setup();
    await user.click(
      within(await row('clearSelection')).getByRole('button', { name: 'Clear Clear selection' }),
    );
    expect(store.get().clearSelection).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Reset all to defaults' }));
    expect(store.get().clearSelection).toEqual(['Escape']);
  });
});
