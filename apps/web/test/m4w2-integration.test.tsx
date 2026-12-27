import type { ShowChangeEvent } from '@beacon/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { LiveSync } from '../src/api/live-sync.js';
import { useAuth } from '../src/api/session.js';
import { staleQueryKeys, queryKeys } from '../src/lib/changes.js';
import { playbackPanel } from '../src/panels/playback.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { servicePanel } from '../src/panels/service.js';
import { showsPanel } from '../src/panels/shows.js';
import { TopBar } from '../src/workspace/top-bar.js';
import type { TopBarProps } from '../src/workspace/top-bar.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const panelProps = {} as PanelProps;
const noop = () => undefined;
const topBarProps: TopBarProps = {
  theme: 'dark',
  onThemeChange: noop,
  onAddPanel: noop,
  layoutNames: ['Tech', 'Sunday'],
  onSaveLayoutAs: noop,
  onSwitchLayout: noop,
  onDeleteLayout: noop,
  onResetLayout: noop,
  onEnablePlacement: null,
  onOpenShortcuts: noop,
};

function withCuelist(): FakeProgram {
  const program = new FakeProgram();
  program.cuelists = [makeCuelist(1, 'Offering', (id) => [makeCue(id, '1', { name: 'Plates' })])];
  return program;
}

describe('confirmations read GET /settings/ui, for every role', () => {
  it.each(['admin', 'operator'] as const)(
    'Playback: Release All asks first by default (%s)',
    async (role) => {
      const user = userEvent.setup();
      const program = withCuelist();
      renderProgram(<playbackPanel.component {...panelProps} />, { program, role });
      await user.click(await screen.findByRole('button', { name: /Release all/ }));
      expect(await screen.findByRole('dialog')).toHaveTextContent('Release all cuelists?');
      expect(program.callsOf('cuelist.releaseAll')).toHaveLength(0);
    },
  );

  it.each(['admin', 'operator'] as const)(
    'Playback: Release All runs at once once the server setting is off (%s)',
    async (role) => {
      const user = userEvent.setup();
      const program = withCuelist();
      program.settings = { 'playback.confirmReleaseAll': false };
      renderProgram(<playbackPanel.component {...panelProps} />, { program, role });
      await waitFor(async () => {
        await user.click(screen.getByRole('button', { name: /Release all/ }));
        expect(program.callsOf('cuelist.releaseAll').length).toBeGreaterThan(0);
      });
      expect(screen.queryByRole('dialog')).toBeNull();
    },
  );

  it('falls back to the defaults when the settings cannot be read', async () => {
    const user = userEvent.setup();
    const program = withCuelist();
    program.settings = null;
    renderProgram(<playbackPanel.component {...panelProps} />, { program, role: 'operator' });
    await user.click(await screen.findByRole('button', { name: /Release all/ }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('a settings change from another Admin reaches an open panel', async () => {
    const user = userEvent.setup();
    const program = withCuelist();
    const { socket } = renderProgram(
      <>
        <LiveSync />
        <playbackPanel.component {...panelProps} />
      </>,
      { program, role: 'operator' },
    );
    await screen.findByRole('button', { name: /Release all/ });
    program.settings = { 'playback.confirmReleaseAll': false };
    act(() =>
      socket.emit('show.changes', {
        entity: 'settings',
        op: 'update',
        ids: ['playback.confirmReleaseAll'],
        patch: [{ op: 'replace', path: '/playback.confirmReleaseAll', value: false }],
        actor: { kind: 'user', id: 'someone-else', displayName: 'Admin', via: 'ui' },
        at: '2026-03-01T10:00:00.000Z',
      } satisfies ShowChangeEvent),
    );
    await waitFor(async () => {
      await user.click(screen.getByRole('button', { name: /Release all/ }));
      expect(program.callsOf('cuelist.releaseAll').length).toBeGreaterThan(0);
    });
  });
});

describe('Show Lock shows who and when', () => {
  const lockedBy = { displayName: 'Sarah', at: '2026-03-01T10:05:00.000Z' };

  it('the Service panel and the top bar name the person', async () => {
    const program = new FakeProgram();
    program.showLocked = true;
    program.lockedBy = lockedBy;
    renderProgram(
      <>
        <TopBar {...topBarProps} />
        <servicePanel.component {...panelProps} />
      </>,
      { program, role: 'operator' },
    );
    const info = await waitFor(() => {
      const element = document.querySelector('[data-role="lock-info"]');
      expect(element).not.toBeNull();
      return element as HTMLElement;
    });
    expect(info).toHaveTextContent('Locked by Sarah at');
    const buttons = await screen.findAllByRole('button', { name: 'Show locked' });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons)
      expect(button).toHaveAttribute('title', expect.stringContaining('Locked by Sarah'));
  });

  it('shows nothing about a lock while unlocked', async () => {
    renderProgram(<servicePanel.component {...panelProps} />, {
      program: new FakeProgram(),
      role: 'operator',
    });
    await screen.findByRole('button', { name: 'Show unlocked' });
    expect(document.querySelector('[data-role="lock-info"]')).toBeNull();
  });

  it('follows a lock set by somebody else without a reload', async () => {
    const program = new FakeProgram();
    const { socket, queryClient } = renderProgram(
      <>
        <LiveSync />
        <servicePanel.component {...panelProps} />
      </>,
      { program, role: 'operator' },
    );
    await screen.findByRole('button', { name: 'Show unlocked' });
    await waitFor(() => expect(socket.handlers.has('show.changes')).toBe(true));
    program.showLocked = true;
    program.lockedBy = lockedBy;
    act(() =>
      socket.emit('show.changes', {
        entity: 'settings',
        op: 'update',
        ids: ['showLock'],
        patch: [{ op: 'replace', path: '/showLock', value: true }],
        actor: { kind: 'user', id: 'u-sarah', displayName: 'Sarah', via: 'ui' },
        at: lockedBy.at,
      } satisfies ShowChangeEvent),
    );
    await waitFor(() =>
      expect(document.querySelector('[data-role="lock-info"]')).toHaveTextContent(
        'Locked by Sarah',
      ),
    );
    expect(queryClient.getQueryState(queryKeys.status)).toBeDefined();
  });
});

describe('own account changes', () => {
  function Authed({ children }: { children: ReactNode }) {
    const { state } = useAuth();
    return state.status === 'authenticated' ? <>{children}</> : null;
  }
  const change = (entity: ShowChangeEvent['entity'], ids: string[]): ShowChangeEvent => ({
    entity,
    op: 'update',
    ids,
    patch: [],
    actor: { kind: 'user', id: 'someone-else', displayName: 'Admin', via: 'ui' },
    at: '2026-03-01T10:00:00.000Z',
  });

  async function setup() {
    const socket = new FakeSocket();
    const me = vi.fn(() => Promise.resolve(makeMe('operator', 'Pat')));
    renderWithProviders(
      <Authed>
        <LiveSync />
      </Authed>,
      { client: fakeClient({ me }), socket },
    );
    await waitFor(() => expect(socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));
    return { socket, me };
  }

  it('re-read /auth/me when the signed-in user is updated, and only then', async () => {
    const { socket, me } = await setup();
    const before = me.mock.calls.length;
    act(() => socket.emit('show.changes', change('user', ['user-somebody-else'])));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(me.mock.calls.length).toBe(before);

    act(() => socket.emit('show.changes', change('user', ['user-operator'])));
    await waitFor(() => expect(me.mock.calls.length).toBe(before + 1));
  });

  it('re-read /auth/me when role permissions change', async () => {
    const { socket, me } = await setup();
    const before = me.mock.calls.length;
    act(() => socket.emit('show.changes', change('settings', ['rolePermissions'])));
    await waitFor(() => expect(me.mock.calls.length).toBe(before + 1));
  });
});

describe('top bar while the saved layout loads', () => {
  it('offers no Add panel or Layout menu until the layout is ready', async () => {
    renderProgram(<TopBar {...topBarProps} layoutReady={false} />, {
      program: new FakeProgram(),
      role: 'admin',
    });
    await screen.findByRole('menubar');
    expect(screen.queryByRole('button', { name: 'Add panel' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Layout' })).toBeNull();
  });

  it('offers them once it is', async () => {
    renderProgram(<TopBar {...topBarProps} layoutReady />, {
      program: new FakeProgram(),
      role: 'admin',
    });
    expect(await screen.findByRole('button', { name: 'Add panel' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Layout' })).toBeInTheDocument();
  });
});

describe('Layout menu', () => {
  async function openMenu(props: Partial<TopBarProps>) {
    const user = userEvent.setup();
    renderProgram(<TopBar {...topBarProps} {...props} />, {
      program: new FakeProgram(),
      role: 'admin',
    });
    await user.click(await screen.findByRole('button', { name: 'Layout' }));
    return { user, menu: await screen.findByRole('menu', { name: 'Layout' }) };
  }

  it('offers save, switch, rename and delete; publishing only when the caller may', async () => {
    const { menu } = await openMenu({ onRenameLayout: noop });
    expect(within(menu).getByRole('menuitem', { name: /Save this page as/ })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Tech' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /Rename page layout/ })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /Delete page layout/ })).toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: /Publish as default/ })).toBeNull();
  });

  it('publishes and unpublishes a role default for an Admin', async () => {
    const onPublishLayout = vi.fn();
    const { user, menu } = await openMenu({ onRenameLayout: noop, onPublishLayout });
    await user.click(within(menu).getByRole('menuitem', { name: /Publish as default for role/ }));
    expect(onPublishLayout).toHaveBeenCalledWith('publish');
    await user.click(await screen.findByRole('button', { name: 'Layout' }));
    await user.click(
      within(await screen.findByRole('menu', { name: 'Layout' })).getByRole('menuitem', {
        name: /Unpublish role default/,
      }),
    );
    expect(onPublishLayout).toHaveBeenLastCalledWith('unpublish');
  });
});

describe('change events invalidate the Admin queries', () => {
  const key = (entity: ShowChangeEvent['entity'], ...ids: string[]) =>
    staleQueryKeys({
      entity,
      op: 'update',
      ids,
      patch: [],
      actor: { kind: 'user', id: 'x', displayName: 'X', via: 'ui' },
      at: '2026-03-01T10:00:00.000Z',
    });

  it('maps users, tokens, roles and settings to their lists', () => {
    expect(key('user', 'u1')).toContainEqual(queryKeys.users);
    expect(key('token', 't1')).toContainEqual(queryKeys.tokens);
    expect(key('settings', 'rolePermissions')).toContainEqual(queryKeys.rolePermissions);
    expect(key('settings', 'playback.confirmReleaseAll')).toContainEqual(queryKeys.settings);
  });
});

describe('Shows: deleting the open show', () => {
  const show = (id: string, name: string) => ({
    id,
    name,
    venueId: 'v1',
    settings: { tempoBpm: 120 },
    createdAt: '2026-03-01T10:00:00.000Z',
    updatedAt: '2026-03-01T10:00:00.000Z',
  });

  function setup() {
    const program = new FakeProgram();
    program.shows = [show('s-open', 'Sunday'), show('s-other', 'Rehearsal')];
    program.venues = [{ id: 'v1', name: 'Hall', createdAt: '2026-03-01T10:00:00.000Z' }];
    program.currentShowId = 's-open';
    program.on('show.delete', () => ({}));
    return program;
  }

  it('asks to close and delete, then sends force', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<showsPanel.component {...panelProps} />, { program });
    const row = (await screen.findByText('Sunday')).closest('tr') as HTMLElement;
    const del = within(row).getByRole('button', { name: 'Delete' });
    expect(del).toBeEnabled();
    await user.click(del);
    const dialog = await screen.findByRole('dialog', { name: 'Close and delete the open show?' });
    expect(program.callsOf('show.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Close and delete' }));
    await waitFor(() => expect(program.callsOf('show.delete')).toHaveLength(1));
    expect(program.callsOf('show.delete')[0]?.input).toEqual({ showId: 's-open', force: true });
  });

  it('deletes another show with the plain confirmation and no force', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<showsPanel.component {...panelProps} />, { program });
    const row = (await screen.findByText('Rehearsal')).closest('tr') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete show?' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('show.delete')).toHaveLength(1));
    expect(program.callsOf('show.delete')[0]?.input).toEqual({ showId: 's-other' });
  });
});
