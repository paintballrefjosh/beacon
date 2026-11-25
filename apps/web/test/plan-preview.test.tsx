import { venuePlanSchema } from '@beacon/core';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { useAuth } from '../src/api/session.js';
import { changeAffectsPreview, previewKey } from '../src/api/plan-preview.js';
import { plan2dPanel } from '../src/panels/plan2d.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { planPreviewRequest } from '../src/state/plan-preview-request.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';
import { makeCue, makeCuelist } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const profile = makeProfile(['Dimmer', 'ColorAdd_R']);
const front = makeFixture(profile, 1, { name: 'Front L', position: { x: -2, y: 3, z: 5 } });
const back = makeFixture(profile, 2, { name: 'Front R', position: { x: 2, y: 3, z: 5 } });
const list = makeCuelist(1, 'Worship Set', (id) => [
  makeCue(id, '4', { name: 'Verse' }),
  makeCue(id, '5', { name: 'Bridge' }),
  makeCue(id, '6'),
]);
const [, cue5, cue6] = list.cues;
const otherListId = 'some-other-cuelist';

beforeAll(() => {
  const context = new Proxy(
    {},
    { get: (_target, key) => (key === 'canvas' ? {} : () => ({ width: 10 })), set: () => true },
  );
  HTMLCanvasElement.prototype.getContext = (() => context) as never;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  fixtureSelection.clear();
  cueFocus.clear();
});

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

/** A preview answer where the first fixture has `a` intensity and the second `b`. */
function previewOf(cueId: string, number: string, a: number, b: number, merged = 'none') {
  return {
    programVersion: 4,
    merged,
    cuelistId: list.id,
    cueId,
    cueNumber: number,
    cueIndex: 0,
    look: {},
    released: [],
    held: {},
    slotValues: {},
    heldSlotValues: {},
    fixtures: [
      { fixtureId: front.id, intensity: a, color: { r: 1, g: 0, b: 0 } },
      { fixtureId: back.id, intensity: b, color: { r: 0, g: 0, b: 1 } },
    ],
    diagnostics: [],
  };
}

type Call = { method: string; path: string; query?: Record<string, unknown> };

function setup() {
  const calls: Call[] = [];
  const command = vi.fn(() => Promise.resolve({}));
  const socket = new FakeSocket();
  const client = fakeClient({
    me: () => Promise.resolve(makeMe('admin')),
    command,
    request: (method: string, path: string, options?: { query?: Record<string, unknown> }) => {
      calls.push({ method, path, ...(options?.query ? { query: options.query } : {}) });
      if (path === '/fixtures') return Promise.resolve([front, back]);
      if (path === '/profiles') return Promise.resolve([profile]);
      if (path === `/cuelists/${list.id}`) return Promise.resolve(list);
      const state = /^\/cuelists\/([^/]+)\/cues\/([^/]+)\/state$/.exec(path);
      if (state) {
        const cueId = state[2] ?? '';
        const merged = options?.query?.['merged'] === 'live' ? 'live' : 'none';
        return Promise.resolve(
          cueId === cue5?.id
            ? previewOf(cueId, '5', 1, 0.25, merged)
            : previewOf(cueId, '6', 0, 0.5, merged),
        );
      }
      if (path === '/preview/programmer') {
        return Promise.resolve({ ...previewOf('', '', 0.75, 0), cuelistId: null, cueId: null });
      }
      if (path === '/history') return Promise.resolve({ undo: [], redo: [] });
      if (path === '/room-objects') return Promise.resolve([]);
      return Promise.resolve(venuePlanSchema.parse({}));
    },
  });
  const Panel = plan2dPanel.component;
  renderWithProviders(
    <Authed>
      <Panel {...({} as PanelProps)} />
    </Authed>,
    { client, socket },
  );
  const stateCalls = () => calls.filter((c) => /\/state$|^\/preview\//.test(c.path));
  return { calls, stateCalls, command, socket };
}

const row = (id: string) => document.querySelector(`li[data-fixture-id="${id}"]`);

describe('Plan2d Live mode', () => {
  it('subscribes to state:fixtures and exposes each fixture look as data attributes', async () => {
    const { socket, stateCalls } = setup();
    await screen.findByLabelText('2D plan of the stage');
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('plan-preview-badge')).not.toBeInTheDocument();
    expect(stateCalls()).toHaveLength(0);

    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 1,
        full: true,
        fixtures: [
          { fixtureId: front.id, intensity: 0.5, color: { r: 1, g: 0.5, b: 0 } },
          { fixtureId: back.id, intensity: 0, color: { r: 1, g: 1, b: 1 } },
        ],
      }),
    );
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '0.5'));
    expect(row(front.id)).toHaveAttribute('data-color', '#ff8000');
    expect(row(front.id)).toHaveAttribute('data-lit', 'true');
    expect(row(back.id)).toHaveAttribute('data-lit', 'false');

    // A delta only changes the fixtures it lists.
    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 1,
        full: false,
        fixtures: [{ fixtureId: back.id, intensity: 1, color: { r: 0, g: 1, b: 0 } }],
      }),
    );
    await waitFor(() => expect(row(back.id)).toHaveAttribute('data-color', '#00ff00'));
    expect(row(back.id)).toHaveAttribute('data-intensity', '1');
    expect(row(front.id)).toHaveAttribute('data-intensity', '0.5');
  });
});

describe('Plan2d "Preview this change" request', () => {
  it('switches a plan that is already open to Preview on the focused cue', async () => {
    const { stateCalls } = setup();
    await screen.findByLabelText('2D plan of the stage');
    expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true');
    act(() => {
      cueFocus.focusCue(list.id, cue5?.id ?? '');
      planPreviewRequest.request();
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('plan-preview-label')).toHaveTextContent(
        'Preview: Worship Set — Cue 5 Bridge',
      ),
    );
    expect(stateCalls()).toHaveLength(1);
  });

  it('honours a request made before the plan panel was open', async () => {
    cueFocus.focusCue(list.id, cue5?.id ?? '');
    planPreviewRequest.request();
    setup();
    await screen.findByLabelText('2D plan of the stage');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    // It is used up: a second plan would not flip by itself.
    expect(planPreviewRequest.take()).toBe(false);
  });

  it('lets a request expire so a plan opened much later stays Live', () => {
    vi.useFakeTimers();
    try {
      planPreviewRequest.request();
      vi.advanceTimersByTime(11_000);
      expect(planPreviewRequest.take()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Plan2d Preview mode', () => {
  it('leaves the live stream, shows the PREVIEW badge and asks for a cue first', async () => {
    const { socket, stateCalls } = setup();
    await screen.findByLabelText('2D plan of the stage');
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('plan-preview-badge')).toHaveTextContent('PREVIEW');
    expect(screen.getByTestId('plan-preview-label')).toHaveTextContent(
      'Preview: select a cue in the Cue Sheet',
    );
    expect(socket.handlers.get('state:fixtures')?.size ?? 0).toBe(0);
    expect(stateCalls()).toHaveLength(0);
  });

  it('fetches the focused cue state, names it, and refetches on focus change', async () => {
    const { stateCalls, command } = setup();
    await screen.findByLabelText('2D plan of the stage');
    await screen.findByLabelText('Unplaced fixtures');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));

    act(() => cueFocus.focusCue(list.id, cue5?.id ?? null));
    await waitFor(() =>
      expect(screen.getByTestId('plan-preview-label')).toHaveTextContent(
        'Preview: Worship Set — Cue 5 Bridge',
      ),
    );
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '1'));
    expect(row(front.id)).toHaveAttribute('data-color', '#ff0000');
    expect(row(back.id)).toHaveAttribute('data-intensity', '0.25');
    expect(row(back.id)).toHaveAttribute('data-color', '#0000ff');
    expect(stateCalls()).toEqual([
      {
        method: 'GET',
        path: `/cuelists/${list.id}/cues/${cue5?.id}/state`,
        query: { merged: 'none' },
      },
    ]);

    // Focus another cue (cue 6 has no name).
    act(() => cueFocus.focusCue(list.id, cue6?.id ?? null));
    await waitFor(() =>
      expect(screen.getByTestId('plan-preview-label')).toHaveTextContent(
        /^Preview: Worship Set — Cue 6$/,
      ),
    );
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '0'));
    expect(row(front.id)).toHaveAttribute('data-lit', 'false');
    expect(row(back.id)).toHaveAttribute('data-intensity', '0.5');
    expect(stateCalls()).toHaveLength(2);

    // Preview only reads: nothing that could change the output was ever sent.
    expect(command).not.toHaveBeenCalled();
    expect(stateCalls().every((c) => c.method === 'GET')).toBe(true);
  });

  it('refetches on show.changes for the focused cuelist only', async () => {
    const { stateCalls, socket } = setup();
    await screen.findByLabelText('2D plan of the stage');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    act(() => cueFocus.focusCue(list.id, cue5?.id ?? null));
    await waitFor(() => expect(stateCalls()).toHaveLength(1));
    await waitFor(() => expect(socket.handlers.get('show.changes')?.size).toBeGreaterThan(0));

    const change = (parentId: string) => ({
      entity: 'cue',
      op: 'update',
      ids: [cue5?.id],
      parentId,
      patch: [],
      actor: { kind: 'user', id: 'u', displayName: 'U' },
    });
    act(() => socket.emit('show.changes', change(otherListId)));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(stateCalls()).toHaveLength(1);

    act(() => socket.emit('show.changes', change(list.id)));
    await waitFor(() => expect(stateCalls()).toHaveLength(2));
  });

  it('merges with live on request', async () => {
    const { stateCalls } = setup();
    await screen.findByLabelText('2D plan of the stage');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    act(() => cueFocus.focusCue(list.id, cue5?.id ?? null));
    await waitFor(() => expect(stateCalls()).toHaveLength(1));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Merge with live' }));
    await waitFor(() => expect(stateCalls()).toHaveLength(2));
    expect(stateCalls()[1]?.query).toEqual({ merged: 'live' });
  });

  it('shows the programmer and refreshes when the programmer topic reports changes', async () => {
    const { stateCalls, socket, command } = setup();
    await screen.findByLabelText('2D plan of the stage');
    await screen.findByLabelText('Unplaced fixtures');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show Live values' }));
    expect(screen.getByTestId('plan-preview-label')).toHaveTextContent('Preview: blind edits');
    await waitFor(() => expect(stateCalls()).toHaveLength(1));
    expect(stateCalls()[0]?.path).toBe('/preview/programmer');
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '0.75'));
    // Two handlers: the plan's own preview refresh, and the programmer feed the plan's quick
    // controls (the edit target) share with every other panel.
    await waitFor(() => expect(socket.handlers.get('programmer')?.size).toBe(2));

    act(() => socket.emit('programmer', { selection: [], values: {} }));
    await waitFor(() => expect(stateCalls()).toHaveLength(2));
    expect(command).not.toHaveBeenCalled();

    // Back to the cue.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show Live values' }));
    await waitFor(() => expect(socket.handlers.get('programmer')?.size ?? 0).toBe(1));
  });

  it('keeps selection working in Preview and returns to the live stream', async () => {
    const { socket } = setup();
    const canvas = await screen.findByLabelText('2D plan of the stage');
    await screen.findByLabelText('Unplaced fixtures');
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    fireEvent.keyDown(canvas, { key: 'a', ctrlKey: true });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([front.id, back.id]));
    expect(await screen.findByText('2 selected')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Live' }));
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    expect(screen.queryByTestId('plan-preview-badge')).not.toBeInTheDocument();
  });
});

describe('changeAffectsPreview', () => {
  const event = (entity: string, extra: Record<string, unknown> = {}) =>
    ({
      entity,
      op: 'update',
      ids: ['x'],
      patch: [],
      actor: { kind: 'user', id: 'u', displayName: 'U' },
      ...extra,
    }) as never;
  const cue = { kind: 'cue', cuelistId: 'L', cueId: 'C' } as const;

  it('follows the cuelist of the previewed cue', () => {
    expect(changeAffectsPreview(event('cue', { parentId: 'L' }), cue)).toBe(true);
    expect(changeAffectsPreview(event('cue', { parentId: 'M' }), cue)).toBe(false);
    expect(changeAffectsPreview(event('cue'), cue)).toBe(true);
    expect(changeAffectsPreview(event('cuelist', { ids: ['L'] }), cue)).toBe(true);
    expect(changeAffectsPreview(event('cuelist', { ids: ['M'] }), cue)).toBe(false);
  });

  it('follows data every look resolves through, and ignores the rest', () => {
    for (const entity of ['preset', 'fixture', 'profile']) {
      expect(changeAffectsPreview(event(entity), cue)).toBe(true);
    }
    for (const entity of ['plan', 'user', 'layout', 'token']) {
      expect(changeAffectsPreview(event(entity), cue)).toBe(false);
    }
    expect(changeAffectsPreview(event('cue', { parentId: 'M' }), { kind: 'programmer' })).toBe(
      true,
    );
  });

  it('keys previews by source and merge mode', () => {
    expect(previewKey(cue, false)).not.toEqual(previewKey(cue, true));
    expect(previewKey({ kind: 'programmer' }, false)).not.toEqual(previewKey(cue, false));
  });
});
