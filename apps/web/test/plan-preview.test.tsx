import { venuePlanSchema } from '@beacon/core';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { useAuth } from '../src/api/session.js';
import { changeAffectsPreview, previewKey } from '../src/api/plan-preview.js';
import { plan2dPanel } from '../src/panels/plan2d.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { editTarget } from '../src/state/edit-target.js';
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
  editTarget.reset();
  planPreviewRequest.clear();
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

function setup(setupOptions: { blind?: boolean; activeCueId?: string | null } = {}) {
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
      if (path === '/programmer') {
        return Promise.resolve({
          selection: [],
          stepping: null,
          values: {},
          effects: [],
          mode: setupOptions.blind ? 'blind' : 'live',
          target: null,
          highlight: false,
          programEffects: [],
        });
      }
      if (path === '/playback') {
        return Promise.resolve({
          grandMaster: 1,
          blackout: false,
          cuelists: setupOptions.activeCueId
            ? [
                {
                  cuelistId: list.id,
                  number: 1,
                  name: list.name,
                  activeCueId: setupOptions.activeCueId,
                  activeCueNumber: '5',
                  activeCueName: 'Bridge',
                  nextCueId: null,
                  nextCueNumber: null,
                  progress: 1,
                  pendingTriggerSec: null,
                  master: 1,
                  releasing: false,
                },
              ]
            : [],
        });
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
    expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'stage');
    expect(screen.getByTestId('plan-view-label')).toHaveTextContent('On stage');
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
  it('shows the cue on a plan that is already open, with a Show stage button', async () => {
    const { stateCalls, socket } = setup();
    await screen.findByLabelText('2D plan of the stage');
    expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'stage');
    act(() => {
      cueFocus.focusCue(list.id, cue5?.id ?? '');
      planPreviewRequest.request(list.id, cue5?.id ?? '');
    });
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'requested'),
    );
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveTextContent(
        'Cue 5 Bridge · Worship Set — not on stage',
      ),
    );
    expect(stateCalls()).toHaveLength(1);
    expect(socket.handlers.get('state:fixtures')?.size ?? 0).toBe(0);

    fireEvent.click(screen.getByTestId('plan-view-label-show-stage'));
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'stage'),
    );
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
  });

  it('honours a request made before the plan panel was open', async () => {
    cueFocus.focusCue(list.id, cue5?.id ?? '');
    planPreviewRequest.request(list.id, cue5?.id ?? '');
    setup();
    await screen.findByLabelText('2D plan of the stage');
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'requested'),
    );
  });

  it('ends when the edit target changes', async () => {
    setup();
    await screen.findByLabelText('2D plan of the stage');
    act(() => planPreviewRequest.request(list.id, cue5?.id ?? ''));
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'requested'),
    );
    act(() => editTarget.setCues(list.id, [cue6?.id ?? '']));
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'cue'),
    );
  });
});

describe('Plan2d follows the edit target', () => {
  it('shows a selected cue, not on stage, and leaves the live stream', async () => {
    const { socket, stateCalls } = setup();
    await screen.findByLabelText('2D plan of the stage');
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    expect(stateCalls()).toHaveLength(0);
    act(() => editTarget.setCues(list.id, [cue5?.id ?? '']));
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveTextContent(
        'Cue 5 Bridge · Worship Set — not on stage',
      ),
    );
    expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'cue');
    expect(socket.handlers.get('state:fixtures')?.size ?? 0).toBe(0);
  });

  it('fetches the cue state, not merged with live, and refetches on a new selection', async () => {
    const { stateCalls, command } = setup();
    await screen.findByLabelText('2D plan of the stage');

    act(() => editTarget.setCues(list.id, [cue5?.id ?? '']));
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

    // Select another cue (cue 6 has no name).
    act(() => editTarget.setCues(list.id, [cue6?.id ?? '']));
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveTextContent(
        /^Cue 6 · Worship Set — not on stage$/,
      ),
    );
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '0'));
    expect(row(front.id)).toHaveAttribute('data-lit', 'false');
    expect(row(back.id)).toHaveAttribute('data-intensity', '0.5');
    expect(stateCalls()).toHaveLength(2);

    // Showing a cue only reads: nothing that could change the output was ever sent.
    expect(command).not.toHaveBeenCalled();
    expect(stateCalls().every((c) => c.method === 'GET')).toBe(true);
  });

  it('says "on stage" for the cue that is playing', async () => {
    setup({ activeCueId: cue5?.id ?? null });
    await screen.findByLabelText('2D plan of the stage');
    act(() => editTarget.setCues(list.id, [cue5?.id ?? '']));
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveTextContent(
        'Cue 5 Bridge · Worship Set — on stage',
      ),
    );
  });

  it('draws the output while the shown cue fades in after GO, then the cue again', async () => {
    const { socket } = setup({ activeCueId: cue5?.id ?? null });
    await screen.findByLabelText('2D plan of the stage');
    act(() => editTarget.setCues(list.id, [cue5?.id ?? '']));
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '1'));
    expect(socket.handlers.get('state:fixtures')?.size ?? 0).toBe(0);

    const playback = (progress: number) => ({
      cuelistId: list.id,
      activeCue: '5',
      progress,
      activeCueId: cue5?.id ?? null,
      activeCueName: 'Bridge',
      nextCue: '6',
      master: 1,
      releasing: false,
      pendingTriggerSec: null,
      programVersion: 4,
    });
    // GO: cue 5 starts fading in. The plan streams the output, fixture by fixture as it ramps.
    act(() => socket.emit('playback', playback(0.3)));
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    expect(screen.getByTestId('plan-view-label')).toHaveTextContent('on stage');
    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 4,
        full: true,
        fixtures: [
          { fixtureId: front.id, intensity: 0.3, color: { r: 1, g: 0, b: 0 } },
          { fixtureId: back.id, intensity: 0.25, color: { r: 0, g: 0, b: 1 } },
        ],
      }),
    );
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '0.3'));
    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 4,
        full: false,
        fixtures: [{ fixtureId: front.id, intensity: 0.7, color: { r: 1, g: 0, b: 0 } }],
      }),
    );
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '0.7'));

    // The fade ends: back to the cue's own look, without the stream.
    act(() => socket.emit('playback', playback(1)));
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size ?? 0).toBe(0));
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '1'));
  });

  it('refetches on show.changes for the shown cuelist only', async () => {
    const { stateCalls, socket } = setup();
    await screen.findByLabelText('2D plan of the stage');
    act(() => editTarget.setCues(list.id, [cue5?.id ?? '']));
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

  it('shows blind edits over the output and refreshes when the programmer changes', async () => {
    const { stateCalls, socket, command } = setup({ blind: true });
    await screen.findByLabelText('2D plan of the stage');
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'blind'),
    );
    expect(screen.getByTestId('plan-view-label')).toHaveTextContent('Blind edits — not on stage');
    await waitFor(() => expect(stateCalls()).toHaveLength(1));
    expect(stateCalls()[0]?.path).toBe('/preview/programmer');
    // Blind edits lie on top of what is live.
    expect(stateCalls()[0]?.query).toEqual({ merged: 'live' });
    await waitFor(() => expect(row(front.id)).toHaveAttribute('data-intensity', '0.75'));

    act(() =>
      socket.emit('programmer', {
        selection: [],
        stepping: null,
        values: {},
        effects: [],
        mode: 'blind',
        target: null,
        highlight: false,
        programEffects: [],
      }),
    );
    await waitFor(() => expect(stateCalls().length).toBeGreaterThan(1));
    expect(command).not.toHaveBeenCalled();
  });

  it('keeps selection working while a cue is shown and returns to the live stream', async () => {
    const { socket } = setup();
    const canvas = await screen.findByLabelText('2D plan of the stage');
    act(() => editTarget.setCues(list.id, [cue5?.id ?? '']));
    await waitFor(() =>
      expect(screen.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'cue'),
    );
    fireEvent.keyDown(canvas, { key: 'a', ctrlKey: true });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([front.id, back.id]));
    expect(await screen.findByText('2 selected')).toBeInTheDocument();

    act(() => editTarget.setLive());
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    expect(screen.getByTestId('plan-view-label')).toHaveTextContent('On stage');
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
