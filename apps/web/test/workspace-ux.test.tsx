import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PANELS, getPanel } from '../src/panels/registry.js';
import { visiblePages } from '../src/workspace/pages.js';
import {
  DEFAULT_BINDINGS,
  actionForEvent,
  findConflicts,
  validateBinding,
} from '../src/state/shortcut-registry.js';
import { shortcutFor } from '../src/state/shortcuts.js';
import { BeaconLogo } from '../src/ui/beacon-logo.js';
import { PANEL_GROUPS, groupPanels } from '../src/workspace/panel-groups.js';
import { TopBar } from '../src/workspace/top-bar.js';
import type { TopBarProps } from '../src/workspace/top-bar.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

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

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicFile = (name: string) => readFileSync(resolve(webRoot, 'public', name));

describe('top bar: the page switcher', () => {
  const pages = visiblePages(() => true, getPanel);

  it('links to every page the user sees and marks the one shown', async () => {
    renderProgram(<TopBar {...topBarProps} pages={pages} activePage="3d" onSelectPage={noop} />, {
      program: new FakeProgram(),
    });
    const nav = await screen.findByRole('navigation', { name: 'Pages' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual([
      'Patch',
      '2D',
      '3D',
      'Consoles',
      'Custom',
    ]);
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '#/patch',
      '#/2d',
      '#/3d',
      '#/consoles',
      '#/custom',
    ]);
    expect(within(nav).getByRole('link', { name: '3D' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: '2D' })).not.toHaveAttribute('aria-current');
  });

  it('goes to a page on a click, and names its shortcut in the tooltip', async () => {
    const user = userEvent.setup();
    const onSelectPage = vi.fn();
    renderProgram(
      <TopBar
        {...topBarProps}
        pages={pages}
        activePage="2d"
        onSelectPage={onSelectPage}
        pageKeys={(page) => (page.id === 'consoles' ? 'Ctrl+Alt+4' : '')}
      />,
      { program: new FakeProgram() },
    );
    const nav = await screen.findByRole('navigation', { name: 'Pages' });
    await user.click(within(nav).getByRole('link', { name: 'Consoles' }));
    expect(onSelectPage).toHaveBeenCalledWith('consoles');
    expect(within(nav).getByRole('link', { name: 'Consoles' }).title).toMatch(/Ctrl\+Alt\+4/);
  });

  it('has no switcher without pages, or for a locked layout', async () => {
    const view = renderProgram(<TopBar {...topBarProps} />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    expect(screen.queryByRole('navigation', { name: 'Pages' })).toBeNull();
    view.unmount();
    renderProgram(
      <TopBar
        {...topBarProps}
        pages={pages}
        activePage="custom"
        onSelectPage={noop}
        layoutLocked
      />,
      { program: new FakeProgram(), role: 'operator', layoutLocked: true },
    );
    await screen.findByRole('menubar');
    expect(screen.queryByRole('navigation', { name: 'Pages' })).toBeNull();
  });

  it('offers "Reset this page to default" in the Layout menu', async () => {
    const user = userEvent.setup();
    const onResetLayout = vi.fn();
    renderProgram(<TopBar {...topBarProps} onResetLayout={onResetLayout} />, {
      program: new FakeProgram(),
    });
    await user.click(await screen.findByRole('button', { name: 'Layout' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Reset this page to default' }));
    expect(onResetLayout).toHaveBeenCalledOnce();
  });
});

describe('top bar: layout undo and redo', () => {
  const history = (over: Partial<NonNullable<TopBarProps['layoutHistory']>> = {}) => ({
    canUndo: true,
    canRedo: false,
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    ...over,
  });

  it('has Undo and Redo buttons that enable and disable with the history', async () => {
    const user = userEvent.setup();
    const h = history();
    renderProgram(<TopBar {...topBarProps} layoutHistory={h} />, { program: new FakeProgram() });
    const undo = await screen.findByRole('button', { name: 'Undo panel change' });
    const redo = screen.getByRole('button', { name: 'Redo panel change' });
    expect(undo).toBeEnabled();
    expect(redo).toBeDisabled();
    expect(redo).toHaveAttribute('title', 'No layout change to redo');
    // The tooltip names the key, which is not the show data's Ctrl+Z.
    expect(undo.title).toMatch(/Ctrl\+Alt\+Z/);
    await user.click(undo);
    expect(h.onUndo).toHaveBeenCalledOnce();
  });

  it('shows the redo key in its tooltip when there is something to redo', async () => {
    renderProgram(
      <TopBar {...topBarProps} layoutHistory={history({ canRedo: true, canUndo: false })} />,
      { program: new FakeProgram() },
    );
    const redo = await screen.findByRole('button', { name: 'Redo panel change' });
    expect(redo.title).toMatch(/Ctrl\+Alt\+Shift\+Z/);
    expect(screen.getByRole('button', { name: 'Undo panel change' })).toBeDisabled();
  });

  it('has no buttons when the layout is locked, or when there is no history', async () => {
    const locked = renderProgram(
      <TopBar {...topBarProps} layoutLocked layoutHistory={history()} />,
      { program: new FakeProgram(), role: 'operator', layoutLocked: true },
    );
    await screen.findByRole('menubar');
    expect(screen.queryByRole('button', { name: 'Undo panel change' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Redo panel change' })).toBeNull();
    locked.unmount();

    renderProgram(<TopBar {...topBarProps} />, { program: new FakeProgram() });
    await screen.findByRole('menubar');
    expect(screen.queryByRole('button', { name: 'Undo panel change' })).toBeNull();
  });
});

describe('layout shortcuts do not take over the show data keys', () => {
  const press = (init: KeyboardEventInit) =>
    new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });

  it('binds Ctrl+Alt+Z and Ctrl+Alt+Shift+Z to the layout, and leaves Ctrl+Z / Ctrl+Y alone', () => {
    expect(DEFAULT_BINDINGS.layoutUndo).toEqual(['Mod+Alt+Z']);
    expect(DEFAULT_BINDINGS.layoutRedo).toContain('Mod+Alt+Shift+Z');

    const layoutUndo = press({ code: 'KeyZ', key: 'z', ctrlKey: true, altKey: true });
    const layoutRedo = press({
      code: 'KeyZ',
      key: 'z',
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
    });
    expect(actionForEvent(layoutUndo, DEFAULT_BINDINGS, 'workspace')).toBe('layoutUndo');
    expect(actionForEvent(layoutRedo, DEFAULT_BINDINGS, 'workspace')).toBe('layoutRedo');

    // Plain Ctrl+Z is the show data's undo (panel scope) and not the layout's.
    const showUndo = press({ code: 'KeyZ', key: 'z', ctrlKey: true });
    expect(actionForEvent(showUndo, DEFAULT_BINDINGS, 'workspace')).toBeNull();
    expect(actionForEvent(showUndo, DEFAULT_BINDINGS, 'panel')).toBe('undo');
    // ...and the layout keys are not the show data's.
    expect(actionForEvent(layoutUndo, DEFAULT_BINDINGS, 'panel')).toBeNull();
    const showRedo = press({ code: 'KeyY', key: 'y', ctrlKey: true });
    expect(actionForEvent(showRedo, DEFAULT_BINDINGS, 'workspace')).toBeNull();
  });

  it('never reaches the global playback shortcuts (GO, Back, Release...)', () => {
    const layoutUndo = press({ code: 'KeyZ', key: 'z', ctrlKey: true, altKey: true });
    expect(actionForEvent(layoutUndo, DEFAULT_BINDINGS, 'global')).toBeNull();
    expect(shortcutFor(layoutUndo, DEFAULT_BINDINGS, 'global')).toBeNull();
    expect(shortcutFor(layoutUndo, DEFAULT_BINDINGS, 'workspace')).toBe('layoutUndo');
  });

  it('is off while typing, like every other shortcut', () => {
    const input = document.createElement('input');
    document.body.append(input);
    let seen: string | null = 'unset';
    input.addEventListener('keydown', (event) => {
      seen = shortcutFor(event, DEFAULT_BINDINGS, 'workspace');
    });
    input.dispatchEvent(press({ code: 'KeyZ', key: 'z', ctrlKey: true, altKey: true }));
    expect(seen).toBeNull();
    input.remove();
  });

  it('does not collide with the other defaults and can be rebound', () => {
    for (const action of ['layoutUndo', 'layoutRedo'] as const) {
      for (const binding of DEFAULT_BINDINGS[action]) {
        expect(findConflicts(DEFAULT_BINDINGS, action, binding)).toEqual([]);
        expect(validateBinding(binding)).toBeNull();
      }
    }
    expect(findConflicts(DEFAULT_BINDINGS, 'highlight', 'Mod+Alt+Z')).toEqual(['layoutUndo']);
  });
});

describe('Add panel menu groups', () => {
  it('puts every panel in exactly one group, and unlisted ones under More', () => {
    const grouped = groupPanels(PANELS);
    const ids = grouped.flatMap((group) => group.panels.map((panel) => panel.id));
    expect(ids.sort()).toEqual(PANELS.map((panel) => panel.id).sort());
    expect(new Set(ids).size).toBe(ids.length);
    expect(grouped.map((group) => group.id)).not.toContain('more');

    const extra = { ...PANELS[0]!, id: 'someNewPanel' };
    expect(groupPanels([extra])).toEqual([{ id: 'more', panels: [extra] }]);
    expect(Object.keys(PANEL_GROUPS)).toContain('more');
  });

  it('shows the headings and every available panel in the menu', async () => {
    const user = userEvent.setup();
    renderProgram(<TopBar {...topBarProps} />, { program: new FakeProgram(), role: 'admin' });
    await user.click(await screen.findByRole('button', { name: 'Add panel' }));
    const menu = await screen.findByTestId('add-panel-menu');
    const groups = within(menu).getAllByRole('group');
    expect(groups.length).toBeGreaterThanOrEqual(4);
    expect(within(menu).getByText('Run the show')).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /^Patch/ })).toBeInTheDocument();
    expect(within(menu).getAllByRole('menuitem').length).toBe(PANELS.length);
  });
});

describe('Beacon logo', () => {
  it('is decorative, drawn from theme colors, and sits left of the name in the top bar', async () => {
    const alone = render(<BeaconLogo size={32} />);
    const svg = alone.container.querySelector('svg')!;
    expect(svg).toHaveAttribute('aria-hidden', 'true');
    expect(svg).toHaveAttribute('width', '32');
    expect(svg.innerHTML).toContain('var(--accent)');
    expect(svg.innerHTML).not.toMatch(/#[0-9a-f]{6}/i); // no fixed colors: themes decide
    alone.unmount();

    renderProgram(<TopBar {...topBarProps} />, { program: new FakeProgram() });
    const logo = await screen.findByTestId('beacon-logo');
    const name = screen.getByTestId('brand-name');
    expect(name).toHaveTextContent('Beacon');
    // Same parent, logo first.
    expect(logo.parentElement).toBe(name.parentElement);
    expect(logo.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is the favicon and the PWA icon too: the same shapes as the package icon', () => {
    const favicon = publicFile('favicon.svg').toString('utf8');
    // The lighthouse (tower, beams, lamp) and not the old sun-burst icon.
    expect(favicon).toContain('<polygon');
    expect(favicon).toContain('<circle');
    expect(favicon).not.toContain('stroke-linecap');
    const manifest = JSON.parse(publicFile('remote.webmanifest').toString('utf8')) as {
      icons: { src: string; sizes: string }[];
    };
    expect(manifest.icons.map((icon) => icon.src)).toEqual([
      '/favicon.svg',
      '/icon-192.png',
      '/icon-512.png',
    ]);
    for (const name of ['icon-192.png', 'icon-512.png']) {
      const png = publicFile(name);
      expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
    }
    const html = readFileSync(resolve(webRoot, 'index.html'), 'utf8');
    expect(html).toContain('href="/favicon.svg"');
    expect(html).toContain('rel="apple-touch-icon"');
  });
});
