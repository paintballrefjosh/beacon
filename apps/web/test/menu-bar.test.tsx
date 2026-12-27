import type { Permission, Role } from '@beacon/core';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { useCan } from '../src/api/session.js';
import { actorCan } from '../src/lib/permissions.js';
import type { SettingsSection } from '../src/settings/section-definition.js';
import { MenuBar } from '../src/workspace/menu-bar.js';
import { buildMenus } from '../src/workspace/menu-model.js';
import type { MenuActionId } from '../src/workspace/menu-model.js';
import type { PageId } from '../src/workspace/pages.js';
import { FakeProgram, renderProgram } from './program-helpers.js';
import { makeMe } from './helpers.js';

const idsOf = (role: Role, layoutLocked = false) => {
  const { actor } = makeMe(role);
  return buildMenus({ can: (permission) => actorCan(actor, permission), layoutLocked }).map(
    (menu) => ({
      id: menu.id,
      entries: menu.entries.flatMap((entry) =>
        entry.kind === 'section'
          ? [entry.section.id]
          : entry.kind === 'action' || entry.kind === 'page'
            ? [entry.id]
            : [],
      ),
    }),
  );
};

describe('menu model: what each role is offered', () => {
  it('gives an Operator no Setup or Admin menu', () => {
    expect(idsOf('operator').map((menu) => menu.id)).toEqual(['file', 'view', 'help']);
  });

  it('gives a Programmer the setup screens its permissions allow, and no Admin menu', () => {
    const menus = idsOf('programmer');
    expect(menus.map((menu) => menu.id)).toEqual(['file', 'setup', 'view', 'help']);
    expect(menus[1]?.entries).toEqual(['surfaces', 'propresenter', 'integrations']);
  });

  it('gives an Admin every section, grouped Setup and Admin', () => {
    const menus = idsOf('admin');
    expect(menus.map((menu) => menu.id)).toEqual(['file', 'setup', 'admin', 'view', 'help']);
    expect(menus[1]?.entries).toEqual([
      'outputSettings',
      'artnetDevices',
      'surfaces',
      'propresenter',
      'networkMidi',
      'integrations',
      'adminSettings',
      'backups',
    ]);
    expect(menus[2]?.entries).toEqual([
      'adminUsers',
      'adminRoles',
      'adminTokens',
      'adminLimits',
      'compliance',
      'adminAudit',
    ]);
  });

  it('offers the File menu by role, and Save, Export and cuelists only with a show open', () => {
    const file = (role: Role, showOpen = true) => {
      const { actor } = makeMe(role);
      const menus = buildMenus({
        can: (permission) => actorCan(actor, permission),
        layoutLocked: false,
        showOpen,
      });
      const menu = menus.find((entry) => entry.id === 'file');
      return menu?.entries.flatMap((entry) => (entry.kind === 'action' ? [entry.id] : [])) ?? [];
    };
    expect(file('admin')).toEqual([
      'newShow',
      'openShow',
      'importShow',
      'importVista',
      'importParts',
      'save',
      'saveAs',
      'export',
      'newCuelist',
      'openCuelist',
    ]);
    expect(file('admin', false)).toEqual(['newShow', 'openShow', 'importShow', 'importVista']);
    expect(file('programmer')).toEqual([
      'openShow',
      'importParts',
      'save',
      'newCuelist',
      'openCuelist',
    ]);
  });

  it('leaves out the settings menus when an administrator locked the layout', () => {
    expect(idsOf('admin', true).map((menu) => menu.id)).toEqual(['file', 'view', 'help']);
  });

  it('hides a menu whose every item needs a permission the user lacks', () => {
    const { actor } = makeMe('admin');
    const held: readonly Permission[] = actor.permissions.filter(
      (p) => !['users.manage', 'integrations.manage', 'limits.manage'].includes(p),
    );
    const menus = buildMenus({
      can: (permission) => permission === null || held.includes(permission),
      layoutLocked: false,
    });
    expect(menus.map((menu) => menu.id)).not.toContain('admin');
  });

  it('offers the phone remote only to people who can program', () => {
    const view = (role: Role) => idsOf(role).find((menu) => menu.id === 'view')?.entries;
    expect(view('operator')).not.toContain('phoneRemote');
    expect(view('programmer')).toContain('phoneRemote');
  });
});

function Bar(props: {
  layoutLocked?: boolean;
  onSection?: (section: SettingsSection) => void;
  onAction?: (action: MenuActionId) => void;
  onPage?: (page: PageId) => void;
}) {
  const can = useCan();
  return (
    <>
      <button type="button">before</button>
      <MenuBar
        menus={buildMenus({ can, layoutLocked: props.layoutLocked === true })}
        theme="dark"
        onThemeChange={vi.fn()}
        onSection={props.onSection ?? vi.fn()}
        onAction={props.onAction ?? vi.fn()}
        onPage={props.onPage ?? vi.fn()}
      />
    </>
  );
}

const title = (name: string) => screen.getByRole('menuitem', { name });

describe('menu bar', () => {
  it('is a menubar of titles that open menus, one tab stop', async () => {
    const user = userEvent.setup();
    renderProgram(<Bar />, { program: new FakeProgram() });
    const bar = await screen.findByRole('menubar', { name: 'Main menu' });
    const titles = within(bar).getAllByRole('menuitem');
    expect(titles.map((el) => el.textContent)).toEqual(['File', 'Setup', 'Admin', 'View', 'Help']);
    for (const el of titles) expect(el).toHaveAttribute('aria-haspopup', 'menu');
    // Only the active title is in the tab order.
    expect(titles.map((el) => el.tabIndex)).toEqual([0, -1, -1, -1, -1]);

    await user.click(title('Setup'));
    const menu = await screen.findByRole('menu');
    expect(title('Setup')).toHaveAttribute('aria-expanded', 'true');
    const items = within(menu)
      .getAllByRole('menuitem')
      .map((el) => el.textContent);
    expect(items).toEqual([
      'Output Settings',
      'Art-Net Devices',
      'Control surfaces',
      'ProPresenter triggers',
      'Network MIDI',
      'Integrations',
      'General settings',
      'Backups',
    ]);
  });

  it('moves between titles with the arrow keys, Home and End', async () => {
    const user = userEvent.setup();
    renderProgram(<Bar />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    await user.tab(); // "before"
    await user.tab();
    expect(title('File')).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(title('Setup')).toHaveFocus();
    expect(title('Setup').tabIndex).toBe(0);
    expect(title('File').tabIndex).toBe(-1);
    await user.keyboard('{End}');
    expect(title('Help')).toHaveFocus();
    await user.keyboard('{ArrowRight}'); // wraps
    expect(title('File')).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(title('Help')).toHaveFocus();
    await user.keyboard('{Home}');
    expect(title('File')).toHaveFocus();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens with ArrowDown or Enter, focusing the first item, and Escape returns to the title', async () => {
    const user = userEvent.setup();
    renderProgram(<Bar />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    title('Setup').focus();
    await user.keyboard('{ArrowDown}');
    const first = await screen.findByRole('menuitem', { name: 'Output Settings' });
    expect(first).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'Art-Net Devices' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(title('Setup')).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(await screen.findByRole('menuitem', { name: 'Output Settings' })).toHaveFocus();
  });

  it('steps to the neighbouring menu with Left and Right while a menu is open', async () => {
    const user = userEvent.setup();
    renderProgram(<Bar />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    title('Setup').focus();
    await user.keyboard('{ArrowDown}');
    await screen.findByRole('menuitem', { name: 'Output Settings' });
    await user.keyboard('{ArrowRight}');
    expect(await screen.findByRole('menuitem', { name: 'Users' })).toHaveFocus();
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(title('Admin')).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{ArrowLeft}');
    expect(await screen.findByRole('menuitem', { name: 'Output Settings' })).toHaveFocus();
  });

  it('runs the picked item and closes; Enter on an item picks it', async () => {
    const user = userEvent.setup();
    const onSection = vi.fn();
    const onAction = vi.fn();
    renderProgram(<Bar onSection={onSection} onAction={onAction} />, {
      program: new FakeProgram(),
    });
    await screen.findByRole('menubar');
    title('Admin').focus();
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(onSection).toHaveBeenCalledOnce();
    expect(onSection.mock.calls[0]?.[0]).toMatchObject({ id: 'adminRoles' });
    expect(screen.queryByRole('menu')).toBeNull();

    await user.click(title('Help'));
    await user.click(await screen.findByRole('menuitem', { name: 'About Beacon' }));
    expect(onAction).toHaveBeenCalledWith('about');
  });

  it('sends Setup > Control surfaces to the Consoles page, not to the Settings window', async () => {
    const user = userEvent.setup();
    const onSection = vi.fn();
    const onPage = vi.fn();
    renderProgram(<Bar onSection={onSection} onPage={onPage} />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    await user.click(title('Setup'));
    await user.click(await screen.findByRole('menuitem', { name: 'Control surfaces' }));
    expect(onPage).toHaveBeenCalledWith('consoles');
    expect(onSection).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens Setup > Art-Net Devices as a window, not on a page', async () => {
    const user = userEvent.setup();
    const onSection = vi.fn();
    const onPage = vi.fn();
    const onAction = vi.fn();
    renderProgram(<Bar onSection={onSection} onPage={onPage} onAction={onAction} />, {
      program: new FakeProgram(),
    });
    await screen.findByRole('menubar');
    await user.click(title('Setup'));
    await user.click(await screen.findByRole('menuitem', { name: 'Art-Net Devices' }));
    expect(onAction).toHaveBeenCalledWith('artnetDevices');
    expect(onPage).not.toHaveBeenCalled();
    expect(onSection).not.toHaveBeenCalled();
  });

  it('opens the menu under the pointer once another one is open, like a desktop menu bar', async () => {
    const user = userEvent.setup();
    renderProgram(<Bar />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    // Nothing open: hovering opens nothing.
    await user.hover(title('View'));
    expect(screen.queryByRole('menu')).toBeNull();

    await user.click(title('Setup'));
    await screen.findByRole('menu');
    await user.hover(title('Help'));
    expect(await screen.findByRole('menuitem', { name: 'About Beacon' })).toBeInTheDocument();
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    expect(title('Help')).toHaveAttribute('aria-expanded', 'true');
    expect(title('Setup')).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes on a click outside and when its own title is pressed again', async () => {
    const user = userEvent.setup();
    renderProgram(<Bar />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    await user.click(title('View'));
    await screen.findByRole('menu');
    await user.click(title('View'));
    expect(screen.queryByRole('menu')).toBeNull();

    await user.click(title('View'));
    await screen.findByRole('menu');
    await user.click(screen.getByRole('button', { name: 'before' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('shows the theme as a radio group in View', async () => {
    const user = userEvent.setup();
    renderProgram(<Bar />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    await user.click(title('View'));
    const dark = await screen.findByRole('menuitemradio', { name: /Dark/ });
    expect(dark).toBeChecked();
    expect(screen.getByRole('menuitemradio', { name: /Light/ })).not.toBeChecked();
  });

  it('shows only what the role may use: an Operator has View and Help', async () => {
    renderProgram(<Bar />, { program: new FakeProgram(), role: 'operator' });
    const bar = await screen.findByRole('menubar');
    expect(
      within(bar)
        .getAllByRole('menuitem')
        .map((el) => el.textContent),
    ).toEqual(['File', 'View', 'Help']);
  });

  it('has no Setup or Admin menu for a locked layout, even for an Admin', async () => {
    renderProgram(<Bar layoutLocked />, { program: new FakeProgram(), role: 'admin' });
    const bar = await screen.findByRole('menubar');
    expect(
      within(bar)
        .getAllByRole('menuitem')
        .map((el) => el.textContent),
    ).toEqual(['File', 'View', 'Help']);
  });
});
