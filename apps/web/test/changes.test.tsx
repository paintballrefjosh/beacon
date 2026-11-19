import type { ShowChangeEvent } from '@beacon/core';
import { act, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { LiveSync } from '../src/api/live-sync.js';
import { useAuth } from '../src/api/session.js';
import { i18next } from '../src/i18n/index.js';
import {
  describeEngineEvent,
  describeForeignChange,
  isForeignChange,
  nameFromPatch,
  staleQueryKeys,
} from '../src/lib/changes.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';

const t = i18next.t.bind(i18next);

function change(overrides: Partial<ShowChangeEvent> = {}): ShowChangeEvent {
  return {
    entity: 'show',
    op: 'update',
    ids: ['show-1'],
    patch: [{ op: 'replace', path: '/name', value: 'Sunday Service' }],
    actor: { kind: 'user', id: 'user-sarah', displayName: 'Sarah', via: 'ui' },
    ...overrides,
  };
}

describe('describeForeignChange', () => {
  it('names the actor, the verb and the entity (SPEC 9.6)', () => {
    expect(describeForeignChange(change(), 'user-admin', t)).toBe(
      'Sarah updated show Sunday Service',
    );
    expect(
      describeForeignChange(
        change({
          op: 'create',
          entity: 'venue',
          patch: [{ op: 'add', path: '', value: { name: 'Main Sanctuary' } }],
        }),
        'user-admin',
        t,
      ),
    ).toBe('Sarah created venue Main Sanctuary');
  });

  it('is silent for your own changes', () => {
    expect(describeForeignChange(change(), 'user-sarah', t)).toBeNull();
    expect(isForeignChange(change(), 'user-sarah')).toBe(false);
    expect(isForeignChange(change(), 'someone-else')).toBe(true);
  });

  it('falls back to a generic sentence without a name, and counts bulk changes', () => {
    expect(describeForeignChange(change({ patch: [], op: 'delete' }), 'x', t)).toBe(
      'Sarah deleted a show',
    );
    expect(describeForeignChange(change({ patch: [], ids: ['a', 'b', 'c'] }), 'x', t)).toBe(
      'Sarah updated 3 show items',
    );
  });

  it('describes AI and token actors by their display name', () => {
    const event = change({
      actor: { kind: 'token', id: 'tok-1', displayName: 'AI assistant', via: 'mcp' },
    });
    expect(describeForeignChange(event, 'user-admin', t)).toContain('AI assistant updated');
  });

  it('describes Show Lock, opened show and output changes', () => {
    const lock = (value: boolean) =>
      change({
        entity: 'settings',
        ids: ['showLock'],
        patch: [{ op: 'replace', path: '/value', value }],
      });
    expect(describeForeignChange(lock(true), 'x', t)).toBe('Sarah turned Show Lock on');
    expect(describeForeignChange(lock(false), 'x', t)).toBe('Sarah turned Show Lock off');
    expect(
      describeForeignChange(change({ entity: 'settings', ids: ['currentShowId'] }), 'x', t),
    ).toBe('Sarah opened a different show');
    expect(describeForeignChange(change({ entity: 'settings', ids: ['outputs'] }), 'x', t)).toBe(
      'Sarah changed the output configuration',
    );
  });

  it('reads names from creates and renames only', () => {
    expect(nameFromPatch(change({ patch: [] }))).toBeNull();
    expect(nameFromPatch(change())).toBe('Sunday Service');
  });
});

describe('engine events and cache invalidation', () => {
  it('describes engine errors and restarts', () => {
    expect(describeEngineEvent({ type: 'error', message: 'socket closed', fatal: false }, t)).toBe(
      'DMX engine problem: socket closed',
    );
    expect(describeEngineEvent({ type: 'error', message: 'worker gone', fatal: true }, t)).toBe(
      'DMX engine stopped: worker gone',
    );
    expect(
      describeEngineEvent({ type: 'restart', restarts: 1, reason: 'watchdog', downMs: 1500 }, t),
    ).toBe('DMX engine restarted (watchdog). Output was down for 1.5 s.');
  });

  it('maps changes to the queries they make stale', () => {
    expect(staleQueryKeys(change())).toContainEqual(['shows']);
    expect(staleQueryKeys(change({ entity: 'settings', ids: ['showLock'] }))).toContainEqual([
      'status',
    ]);
    expect(staleQueryKeys(change({ entity: 'settings', ids: ['outputs'] }))).toContainEqual([
      'outputs',
    ]);
    expect(staleQueryKeys(change({ entity: 'effect' }))).toEqual([['effects'], ['history']]);
  });
});

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

describe('LiveSync', () => {
  async function setup() {
    const socket = new FakeSocket();
    const client = fakeClient({ me: () => Promise.resolve(makeMe('admin', 'Admin')) });
    renderWithProviders(
      <Authed>
        <LiveSync />
      </Authed>,
      { client, socket },
    );
    await waitFor(() => expect(socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));
    return socket;
  }

  it('toasts a change made by a different actor and ignores your own', async () => {
    const socket = await setup();

    act(() => socket.emit('show.changes', change()));
    expect(await screen.findByText('Sarah updated show Sunday Service')).toBeInTheDocument();

    act(() =>
      socket.emit(
        'show.changes',
        change({
          actor: { kind: 'user', id: 'user-admin', displayName: 'Admin', via: 'ui' },
          patch: [{ op: 'replace', path: '/name', value: 'My own rename' }],
        }),
      ),
    );
    expect(screen.queryByText(/My own rename/)).not.toBeInTheDocument();
  });

  it('warns about engine errors', async () => {
    const socket = await setup();
    act(() => socket.emit('engine.events', { type: 'error', message: 'port busy', fatal: false }));
    expect(await screen.findByText('DMX engine problem: port busy')).toBeInTheDocument();
  });
});
