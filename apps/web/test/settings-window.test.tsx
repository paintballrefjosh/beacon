import { DEFAULT_ROLE_PERMISSIONS, ROLES } from '@beacon/core';
import type { Permission, Role } from '@beacon/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsHost, useOpenSettings } from '../src/settings/settings-host.js';
import { TopBar } from '../src/workspace/top-bar.js';
import type { TopBarProps } from '../src/workspace/top-bar.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

const AT = '2026-03-01T10:00:00.000Z';
const noop = () => undefined;
const topBarProps: TopBarProps = {
  theme: 'dark',
  onThemeChange: noop,
  onAddPanel: noop,
  layoutNames: [],
  onSaveLayoutAs: noop,
  onSwitchLayout: noop,
  onDeleteLayout: noop,
  onResetLayout: noop,
  onEnablePlacement: null,
  onOpenShortcuts: noop,
};

const user = (id: string, name: string, role: Role) => ({
  id,
  name,
  role,
  disabled: false,
  createdAt: AT,
});

function program(): FakeProgram {
  const p = new FakeProgram();
  p.users = [user('user-admin', 'Admin', 'admin'), user('u-sarah', 'Sarah', 'operator')];
  const effective: Record<string, Permission[]> = {};
  for (const role of ROLES) effective[role] = [...DEFAULT_ROLE_PERMISSIONS[role]];
  p.rolePermissions = {
    overrides: {},
    defaults: structuredClone(effective),
    effective,
  };
  p.adminSettings = {
    'network.host': '127.0.0.1',
    'network.port': 8080,
    'network.https': false,
    'presets.unlink': 'type',
    'startup.mode': 'on-open',
    'venue.createHouseLook': true,
    'playback.backTimeSec': null,
    'playback.snapAt': 0,
    'playback.restoreHouseReleaseSec': 1,
    'playback.confirmReleaseAll': true,
    'playback.confirmRestoreHouse': false,
    showLock: false,
    showLockedBy: null,
    currentShowId: null,
  };
  return p;
}

function App() {
  return (
    <SettingsHost>
      <TopBar {...topBarProps} />
    </SettingsHost>
  );
}

const windowEl = () => screen.findByRole('dialog', { name: 'Settings' });
const nav = () => screen.getByRole('navigation', { name: 'Settings sections' });

async function openFrom(
  ui: ReturnType<typeof userEvent.setup>,
  menu: string,
  item: string | RegExp,
) {
  await ui.click(await screen.findByRole('menuitem', { name: menu }));
  await ui.click(await screen.findByRole('menuitem', { name: item }));
  return windowEl();
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Settings window: opening', () => {
  it('opens at the section picked in the menu, with the sidebar grouped Setup and Administration', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    const dialog = await openFrom(ui, 'Setup', 'General settings');
    expect(within(dialog).getByRole('heading', { name: 'General settings' })).toBeInTheDocument();
    const sidebar = within(nav());
    expect(sidebar.getByRole('group', { name: 'Setup' })).toBeInTheDocument();
    expect(sidebar.getByRole('group', { name: 'Administration' })).toBeInTheDocument();
    expect(sidebar.getByRole('button', { name: 'General settings' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    // The section is the old panel's screen.
    expect(await within(dialog).findByLabelText(/Ask before Release All/)).toBeInTheDocument();
    // The selected section has focus, not the close button.
    expect(sidebar.getByRole('button', { name: 'General settings' })).toHaveFocus();
  });

  it('opens at an Admin item and switches section without closing', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    const dialog = await openFrom(ui, 'Admin', 'Users');
    expect(await within(dialog).findByTestId('user-row-Sarah')).toBeInTheDocument();
    await ui.click(within(nav()).getByRole('button', { name: 'General settings' }));
    expect(within(dialog).getByRole('heading', { name: 'General settings' })).toBeInTheDocument();
    expect(within(dialog).queryByTestId('user-row-Sarah')).toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('lists only the sections a Programmer may use', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program(), role: 'programmer' });
    await openFrom(ui, 'Setup', 'ProPresenter triggers');
    const sidebar = within(nav());
    // Control surfaces are not here: they live on the Consoles page.
    expect(sidebar.getAllByRole('button').map((el) => el.textContent)).toEqual([
      'ProPresenter triggers',
      'Integrations',
    ]);
    expect(sidebar.queryByRole('group', { name: 'Administration' })).toBeNull();
  });

  it('refuses a section the user may not open', async () => {
    let open: ((id: string) => boolean) | null = null;
    function Probe() {
      const opener = useOpenSettings();
      open = (id) => opener(id);
      return null;
    }
    renderProgram(
      <SettingsHost>
        <Probe />
      </SettingsHost>,
      { program: program(), role: 'programmer' },
    );
    await waitFor(() => expect(open).not.toBeNull());
    expect(open!('adminUsers')).toBe(false);
    expect(open!('nope')).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    // Control surfaces moved to the Consoles page: there is no such section any more.
    expect(open!('surfaces')).toBe(false);
    expect(open!('propresenter')).toBe(true);
    expect(await windowEl()).toBeInTheDocument();
  });
});

describe('Settings window: closing', () => {
  it('closes with Escape and returns focus to the menu it was opened from', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    await openFrom(ui, 'Admin', 'Audit log');
    await ui.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Admin' })).toHaveFocus());
  });

  it('closes with its close button', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    await openFrom(ui, 'Setup', 'General settings');
    await ui.click(screen.getByRole('button', { name: 'Close settings' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Setup' })).toHaveFocus());
  });

  it('keeps focus inside while open', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    const dialog = await openFrom(ui, 'Setup', 'General settings');
    for (let i = 0; i < 40; i++) {
      await ui.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it('does not close on a click outside it', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    await openFrom(ui, 'Setup', 'General settings');
    const overlay = document.querySelector('[data-state="open"][class*="overlay"]');
    expect(overlay).not.toBeNull();
    await ui.click(overlay as Element);
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
  });
});

describe('Settings window: unsaved changes', () => {
  async function editSettings(ui: ReturnType<typeof userEvent.setup>) {
    const dialog = await openFrom(ui, 'Setup', 'General settings');
    await ui.click(await within(dialog).findByLabelText(/Ask before Release All/));
    expect(within(dialog).getByText('Unsaved changes')).toBeInTheDocument();
    return dialog;
  }

  it('asks before switching section, and keeps the edit when told to keep editing', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    const dialog = await editSettings(ui);
    await ui.click(within(nav()).getByRole('button', { name: 'Users' }));
    const confirm = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    expect(confirm).toHaveTextContent('“General settings” has changes that are not saved yet');
    await ui.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Discard/ })).toBeNull());
    expect(within(dialog).getByRole('heading', { name: 'General settings' })).toBeInTheDocument();
    expect(within(dialog).getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('switches once the edit is discarded', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    const dialog = await editSettings(ui);
    await ui.click(within(nav()).getByRole('button', { name: 'Users' }));
    const confirm = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await ui.click(within(confirm).getByRole('button', { name: 'Discard changes' }));
    expect(await within(dialog).findByTestId('user-row-Sarah')).toBeInTheDocument();
    // Nothing is pending any more: leaving Users is not guarded.
    await ui.click(within(nav()).getByRole('button', { name: 'General settings' }));
    expect(screen.queryByRole('dialog', { name: /Discard/ })).toBeNull();
  });

  it('asks before closing, for Escape and the close button alike', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    await editSettings(ui);
    await ui.keyboard('{Escape}');
    const confirm = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    // Escape goes to the question first, which leaves the window open.
    await ui.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Discard/ })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    expect(confirm).not.toBeInTheDocument();

    await ui.click(screen.getByRole('button', { name: 'Close settings' }));
    const again = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await ui.click(within(again).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Setup' })).toHaveFocus());
  });
});

describe('Settings window: dialogs opened by a section', () => {
  it('stack above the window, and Escape closes only the top one', async () => {
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    const dialog = await openFrom(ui, 'Admin', 'Users');
    await ui.click(await within(dialog).findByRole('button', { name: 'New user' }));
    const nested = await screen.findByRole('dialog', { name: 'New user' });
    expect(nested).toBeInTheDocument();
    // Both dialogs are in the page; the nested one comes later, so it is on top.
    const all = screen.getAllByRole('dialog');
    expect(all.indexOf(nested)).toBeGreaterThan(all.indexOf(dialog));
    await within(nested).findByLabelText('Name');
    await ui.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New user' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
  });
});

describe('Settings window: narrow screens', () => {
  it('uses a select instead of the sidebar', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const ui = userEvent.setup();
    renderProgram(<App />, { program: program() });
    const dialog = await openFrom(ui, 'Setup', 'General settings');
    const picker = within(dialog).getByRole('combobox', { name: 'Section' });
    expect(picker).toHaveValue('adminSettings');
    expect(within(nav()).queryByRole('button')).toBeNull();
    await ui.selectOptions(picker, 'adminUsers');
    expect(await within(dialog).findByTestId('user-row-Sarah')).toBeInTheDocument();
  });
});
