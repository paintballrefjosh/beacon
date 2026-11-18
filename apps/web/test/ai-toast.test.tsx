import type { ShowChangeEvent } from '@beacon/core';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { LiveSync } from '../src/api/live-sync.js';
import { useAuth } from '../src/api/session.js';
import { i18next } from '../src/i18n/index.js';
import { describeAiCueChange } from '../src/lib/changes.js';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';

const t = i18next.t.bind(i18next);

function aiCue(overrides: Partial<ShowChangeEvent> = {}): ShowChangeEvent {
  return {
    entity: 'cue',
    op: 'create',
    ids: ['cue-5'],
    parentId: 'list-1',
    patch: [{ op: 'add', path: '', value: { number: '5', name: 'Quiet blue' } }],
    actor: { kind: 'token', id: 'tok-1', displayName: 'AI assistant', via: 'mcp' },
    ...overrides,
  };
}

describe('describeAiCueChange', () => {
  it('names the AI and says the cue needs review', () => {
    expect(describeAiCueChange(aiCue(), 'user-admin', t)).toBe(
      'AI assistant recorded Cue 5 — review',
    );
    expect(
      describeAiCueChange(aiCue({ op: 'update', patch: [] }), 'user-admin', t, {
        cueNumber: () => '12',
        entityName: () => null,
      }),
    ).toBe('AI assistant changed Cue 12 — review');
    expect(describeAiCueChange(aiCue({ ids: ['a', 'b', 'c'], patch: [] }), 'user-admin', t)).toBe(
      'AI assistant recorded 3 cues — review',
    );
    expect(describeAiCueChange(aiCue({ patch: [] }), 'user-admin', t)).toBe(
      'AI assistant recorded a cue — review',
    );
  });

  it("ignores people, other entities, deletes and the actor's own change", () => {
    const person = { kind: 'user' as const, id: 'sarah', displayName: 'Sarah', via: 'ui' as const };
    expect(describeAiCueChange(aiCue({ actor: person }), 'user-admin', t)).toBeNull();
    expect(describeAiCueChange(aiCue({ entity: 'preset' }), 'user-admin', t)).toBeNull();
    expect(describeAiCueChange(aiCue({ op: 'delete' }), 'user-admin', t)).toBeNull();
    expect(describeAiCueChange(aiCue(), 'tok-1', t)).toBeNull();
  });
});

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

async function setup(role: 'admin' | 'operator' = 'admin', open?: (id: string) => void) {
  const socket = new FakeSocket();
  const client = fakeClient({ me: () => Promise.resolve(makeMe(role, 'Admin')) });
  renderWithProviders(
    <Authed>
      <PanelOpenerContext.Provider value={open ?? null}>
        <LiveSync />
      </PanelOpenerContext.Provider>
    </Authed>,
    { client, socket },
  );
  await waitFor(() => expect(socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));
  return socket;
}

describe('AI change toast', () => {
  it('toasts "AI assistant recorded Cue 5 — review" with a Review action that opens AI Review', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    const socket = await setup('admin', open);
    // Nothing is watching cuelist 1: an AI change still tells you.
    act(() => socket.emit('show.changes', aiCue()));
    expect(await screen.findByText('AI assistant recorded Cue 5 — review')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Review' }));
    expect(open).toHaveBeenCalledWith('aiReview');
    await waitFor(() =>
      expect(screen.queryByText(/AI assistant recorded/)).not.toBeInTheDocument(),
    );
  });

  it('toasts the same cue only once in a burst of AI edits', async () => {
    const socket = await setup('admin', vi.fn());
    act(() => {
      socket.emit('show.changes', aiCue({ op: 'update', patch: [] }));
      socket.emit('show.changes', aiCue({ op: 'update', patch: [] }));
    });
    expect(await screen.findAllByRole('button', { name: 'Review' })).toHaveLength(1);
  });

  it("gives a person's change the normal toast without a Review action", async () => {
    const socket = await setup('admin', vi.fn());
    act(() =>
      socket.emit(
        'show.changes',
        aiCue({
          entity: 'venue',
          ids: ['v1'],
          parentId: undefined,
          patch: [{ op: 'add', path: '', value: { name: 'Main Sanctuary' } }],
          actor: { kind: 'user', id: 'sarah', displayName: 'Sarah', via: 'ui' },
        }),
      ),
    );
    expect(await screen.findByText('Sarah created venue Main Sanctuary')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review' })).not.toBeInTheDocument();
  });

  it('does not offer a review to a user who cannot edit cues', async () => {
    const socket = await setup('operator', vi.fn());
    act(() => socket.emit('show.changes', aiCue()));
    // An Operator watches no cue panel, so the generic path stays silent as well.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole('button', { name: 'Review' })).not.toBeInTheDocument();
    expect(screen.queryByText(/review/)).not.toBeInTheDocument();
  });
});
