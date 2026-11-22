import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IDockviewHeaderActionsProps, IDockviewPanelHeaderProps } from 'dockview-react';
import { readLayoutLocked } from '../src/api/session.js';
import { layoutForRole } from '../src/workspace/default-layouts.js';
import { GroupActions, LayoutLockContext, PanelTab } from '../src/workspace/panel-host.js';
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

describe('readLayoutLocked', () => {
  it('treats a missing flag as unlocked and reads the flag from the session', () => {
    expect(readLayoutLocked({ actor: {}, user: null, token: null })).toBe(false);
    expect(readLayoutLocked(null)).toBe(false);
    expect(readLayoutLocked({ layoutLocked: true })).toBe(true);
    expect(readLayoutLocked({ layoutLocked: false })).toBe(false);
    expect(readLayoutLocked({ user: { layoutLocked: true } })).toBe(true);
    expect(readLayoutLocked({ actor: { layoutLocked: true } })).toBe(true);
    expect(readLayoutLocked({ layoutLocked: 'yes' })).toBe(false);
  });
});

describe('operator default layout', () => {
  it('is the Service panel alone', () => {
    expect(layoutForRole('operator')).toEqual([{ panel: 'service' }]);
  });
});

describe('top bar with a locked layout', () => {
  it('hides Add panel and the layout menu but keeps the menu bar, user menu and Show Lock', async () => {
    renderProgram(<TopBar {...topBarProps} layoutLocked />, {
      program: new FakeProgram(),
      role: 'operator',
      layoutLocked: true,
    });
    expect(await screen.findByRole('menubar')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add panel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Layout' })).toBeNull();
    expect(screen.getByRole('button', { name: 'operator-user' })).toBeInTheDocument();
  });

  it('shows them when the layout is not locked', async () => {
    renderProgram(<TopBar {...topBarProps} />, { program: new FakeProgram(), role: 'operator' });
    expect(await screen.findByRole('button', { name: 'Add panel' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Layout' })).toBeInTheDocument();
  });
});

describe('panel tabs and group actions with a locked layout', () => {
  const tabProps = {
    api: {
      component: 'service',
      title: 'Service',
      close: vi.fn(),
      onDidTitleChange: () => ({ dispose: () => undefined }),
    },
  } as unknown as IDockviewPanelHeaderProps;
  const actionProps = {
    api: { location: { type: 'grid' }, moveTo: vi.fn() },
    containerApi: { groups: [], addFloatingGroup: vi.fn(), addPopoutGroup: vi.fn() },
    group: {},
  } as unknown as IDockviewHeaderActionsProps;

  it('has a close button, float and pop-out when unlocked', () => {
    render(<PanelTab {...tabProps} />);
    expect(screen.getByRole('button', { name: 'Close panel' })).toBeInTheDocument();
    render(<GroupActions {...actionProps} />);
    expect(screen.getByRole('button', { name: 'Float this panel group' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open in a new window' })).toBeInTheDocument();
  });

  it('hides all of them when locked', () => {
    render(
      <LayoutLockContext.Provider value>
        <PanelTab {...tabProps} />
        <GroupActions {...actionProps} />
      </LayoutLockContext.Provider>,
    );
    expect(screen.getByText('Service')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close panel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Float this panel group' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open in a new window' })).toBeNull();
  });
});
