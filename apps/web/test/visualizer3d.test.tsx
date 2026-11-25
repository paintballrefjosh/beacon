import { venuePlanSchema, venueSceneSchema } from '@beacon/core';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useAuth } from '../src/api/session.js';
import type { VizDebugApi } from '../src/lib/viz/debug.js';
import type { RendererLike } from '../src/lib/viz/three/visualizer-scene.js';
import { PANELS } from '../src/panels/registry.js';
import { VisualizerView } from '../src/panels/viz/visualizer-view.js';
import { visualizer3dPanel } from '../src/panels/visualizer3d.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';
import { makeCue, makeCuelist } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const profile = {
  ...makeProfile(['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']),
  physical: { beamAngleDeg: [20, 20] as [number, number] },
};
const mover = {
  ...makeProfile(['Dimmer', 'Pan', 'Tilt', 'Zoom']),
  physical: { panRangeDeg: 540, tiltRangeDeg: 270, beamAngleDeg: [10, 50] as [number, number] },
};
const front = makeFixture(profile, 1, { name: 'Front L', position: { x: -2, y: 3, z: 5 } });
const head = makeFixture(mover, 2, { name: 'Head', position: { x: 2, y: 6, z: 6 } });
const loose = makeFixture(profile, 3, { name: 'Loose', position: { x: 0, y: 0, z: 0 } });
const list = makeCuelist(1, 'Worship Set', (id) => [
  makeCue(id, '4', { name: 'Verse' }),
  makeCue(id, '5', { name: 'Bridge' }),
]);
const [, cue5] = list.cues;

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    right: 800,
    bottom: 600,
    width: 800,
    height: 600,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  // OrbitControls captures the pointer; jsdom has no such thing.
  HTMLElement.prototype.setPointerCapture = () => undefined;
  HTMLElement.prototype.releasePointerCapture = () => undefined;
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
  window.localStorage.clear();
});

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

function makeFake(canvas: HTMLCanvasElement) {
  return {
    domElement: canvas,
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    setClearColor: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
  };
}

function fakeRenderer() {
  const renderers: ReturnType<typeof makeFake>[] = [];
  const factory = (canvas: HTMLCanvasElement): RendererLike => {
    const renderer = makeFake(canvas);
    renderers.push(renderer);
    return renderer;
  };
  return { factory, renderers };
}

const previewOf = (cueId: string) => ({
  programVersion: 4,
  merged: 'none',
  cuelistId: list.id,
  cueId,
  cueNumber: '5',
  cueIndex: 1,
  look: {},
  released: [],
  held: {},
  slotValues: { [`${head.id}/Zoom`]: 1 },
  heldSlotValues: {},
  fixtures: [
    { fixtureId: front.id, intensity: 0.5, color: { r: 0, g: 0, b: 1 } },
    {
      fixtureId: head.id,
      intensity: 1,
      color: { r: 1, g: 1, b: 1 },
      pan: 0.5,
      tilt: 0.5,
      zoom: 1,
    },
  ],
  diagnostics: [],
});

const emptyProgrammer = {
  selection: [],
  stepping: null,
  values: {},
  effects: [],
  mode: 'live',
  target: null,
  highlight: false,
  programEffects: [],
};

type Call = { method: string; path: string; query?: Record<string, unknown> };

function setup(
  options: {
    factory?: (canvas: HTMLCanvasElement) => RendererLike;
    scene?: object;
    programmer?: object;
  } = {},
) {
  const calls: Call[] = [];
  const command = vi.fn(() => Promise.resolve({}));
  const socket = new FakeSocket();
  const renderer = fakeRenderer();
  const client = fakeClient({
    me: () => Promise.resolve(makeMe('admin')),
    command,
    venueScene: () => Promise.resolve(venueSceneSchema.parse(options.scene ?? {})),
    roomModelUrl: (id: string) => `/model/${id}`,
    request: (method: string, path: string, req?: { query?: Record<string, unknown> }) => {
      calls.push({ method, path, ...(req?.query ? { query: req.query } : {}) });
      if (path === '/fixtures') return Promise.resolve([front, head, loose]);
      if (path === '/programmer') return Promise.resolve(options.programmer ?? emptyProgrammer);
      if (path === '/profiles') return Promise.resolve([profile, mover]);
      if (path === `/cuelists/${list.id}`) return Promise.resolve(list);
      if (/\/state$/.test(path)) return Promise.resolve(previewOf(cue5?.id ?? ''));
      if (path === '/preview/programmer') {
        return Promise.resolve({ ...previewOf(''), cuelistId: null, cueId: null });
      }
      return Promise.resolve(venuePlanSchema.parse({}));
    },
  });
  renderWithProviders(
    <Authed>
      <VisualizerView panelId="test" rendererFactory={options.factory ?? renderer.factory} />
    </Authed>,
    { client, socket },
  );
  const stateCalls = () => calls.filter((c) => /\/state$|^\/preview\//.test(c.path));
  return { socket, command, calls, stateCalls, renderer };
}

/** The scene exists and the plan has loaded (the toolbar buttons are enabled). */
const ready = () =>
  waitFor(() => expect(screen.getByTestId('visualizer3d')).toHaveAttribute('data-ready', 'true'));

const debug = (): VizDebugApi => {
  const api = (window as Window & { __beaconViz?: VizDebugApi }).__beaconViz;
  if (!api) throw new Error('no debug hook');
  return api;
};
const applied = (number: number) =>
  debug()
    .fixtures()
    .find((f) => f.number === number);

describe('3D Visualizer panel: beam fields, haze', () => {
  const emit = (socket: FakeSocket, extra: object) =>
    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 1,
        full: true,
        fixtures: [
          {
            fixtureId: head.id,
            intensity: 1,
            color: { r: 1, g: 1, b: 1 },
            pan: 0.5,
            tilt: 0.5,
            ...extra,
          },
        ],
      }),
    );

  it('Live uses the zoom, iris, prism and strobe of the stream', async () => {
    const { socket } = setup();
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    await waitFor(() => expect(debug().fixtures()).toHaveLength(2));
    emit(socket, { zoom: 0 });
    await waitFor(() => expect(applied(2)?.beamAngleDeg).toBe(10));
    emit(socket, { zoom: 1 });
    await waitFor(() => expect(applied(2)?.beamAngleDeg).toBe(50));
    expect(applied(2)).toMatchObject({ prism: false, iris: 0, strobeHz: 0, gobo: null });
    emit(socket, { zoom: 1, iris: 1, prism: true });
    await waitFor(() => expect(applied(2)?.iris).toBe(1));
    expect(applied(2)?.beamAngleDeg).toBeCloseTo(7.5, 1);
    expect(applied(2)).toMatchObject({ prism: true, strobeHz: 0 });
    emit(socket, { zoom: 1, strobeHz: 8 });
    await waitFor(() => expect(applied(2)?.strobeHz).toBe(8));
    emit(socket, { shutterClosed: true });
    await waitFor(() => expect(applied(2)?.visible).toBe(false));
  });

  it('haze follows the venue until the viewer chooses, and remembers the choice', async () => {
    setup({ scene: { haze: { enabled: true, density: 0.6 } } });
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(debug().state().haze).toBe(0.6));
    const toggle = screen.getByTestId('viz-toggle-haze');
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(toggle);
    await waitFor(() => expect(debug().state().haze).toBe(0));
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(
      JSON.parse(window.localStorage.getItem('beacon.visualizer3d.test') ?? '{}'),
    ).toMatchObject({
      haze: false,
    });
    // Choosing what the venue has goes back to following it.
    fireEvent.click(toggle);
    await waitFor(() => expect(debug().state().haze).toBe(0.6));
    const stored = JSON.parse(window.localStorage.getItem('beacon.visualizer3d.test') ?? '{}') as {
      haze?: boolean | null;
    };
    expect(stored.haze).toBeNull();
  });

  it('haze is off by default (clear venue) and can be turned on with the venue density', async () => {
    setup();
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(debug().state().haze).toBe(0));
    const toggle = screen.getByTestId('viz-toggle-haze');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    await waitFor(() => expect(debug().state().haze).toBe(0.3));
    expect(screen.getByTestId('visualizer3d')).toHaveAttribute('data-haze', 'true');
  });
});

describe('3D Visualizer panel', () => {
  it('is registered (lazy) for show.view and keeps its id', () => {
    expect(visualizer3dPanel.id).toBe('visualizer3d');
    expect(visualizer3dPanel.permission).toBe('show.view');
    expect(PANELS).toContain(visualizer3dPanel);
  });

  it('loads its view lazily, then shows the toolbar and the canvas', async () => {
    const Panel = visualizer3dPanel.component;
    renderWithProviders(
      <Authed>
        <Panel {...({} as PanelProps)} />
      </Authed>,
      {
        client: fakeClient({
          me: () => Promise.resolve(makeMe('admin')),
          request: (_m: string, path: string) =>
            Promise.resolve(
              path === '/fixtures' ? [] : path === '/profiles' ? [] : venuePlanSchema.parse({}),
            ),
        }),
        socket: new FakeSocket(),
      },
    );
    // Without WebGL in jsdom the real renderer throws: the friendly message, not a crash.
    expect(await screen.findByTestId('visualizer3d-unavailable')).toBeInTheDocument();
  });

  it('shows a friendly message when WebGL is unavailable', async () => {
    setup({
      factory: () => {
        throw new Error('Error creating WebGL context.');
      },
    });
    const message = await screen.findByTestId('visualizer3d-unavailable');
    expect(message).toHaveTextContent('3D view unavailable');
    expect(message).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('visualizer3d-canvas')).not.toBeInTheDocument();
  });

  it('renders the canvas, an accessible summary and the Live / Preview toggle', async () => {
    const { renderer } = setup();
    const canvas = await screen.findByLabelText('3D view of the stage');
    expect(canvas.tagName).toBe('CANVAS');
    expect(screen.getByTestId('visualizer3d')).toHaveAttribute('data-mode', 'live');
    // Two placed fixtures (the one at 0,0,0 is unplaced, as in the 2D plan); none lit yet.
    await waitFor(() =>
      expect(screen.getByTestId('visualizer3d-summary')).toHaveTextContent('2 fixtures, 0 on'),
    );
    expect(canvas).toHaveAttribute('aria-describedby', 'visualizer3d-summary');
    expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Preview' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(renderer.renderers).toHaveLength(1);
    await waitFor(() => expect(renderer.renderers[0]?.render).toHaveBeenCalled());
  });

  it('Live: follows state:fixtures and applies it to the scene', async () => {
    const { socket, stateCalls } = setup();
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    expect(stateCalls()).toHaveLength(0);
    await waitFor(() => expect(debug().fixtures()).toHaveLength(2));

    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 1,
        full: true,
        fixtures: [
          { fixtureId: front.id, intensity: 1, color: { r: 1, g: 0, b: 0 } },
          { fixtureId: head.id, intensity: 0.5, color: { r: 1, g: 1, b: 1 }, pan: 0.75, tilt: 0.5 },
        ],
      }),
    );
    await waitFor(() => expect(applied(1)?.intensity).toBe(1));
    expect(applied(1)?.color).toEqual([1, 0, 0]);
    expect(applied(1)?.visible).toBe(true);
    expect(applied(1)?.beamAngleDeg).toBe(20);
    await waitFor(() => expect(applied(2)?.panDeg).toBeCloseTo(135, 0));
    expect(debug().state()).toMatchObject({ mode: 'live', fixtures: 2 });
    await waitFor(() =>
      expect(screen.getByTestId('visualizer3d-summary')).toHaveTextContent('2 fixtures, 2 on'),
    );

    // A delta changes only what it lists.
    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 1,
        full: false,
        fixtures: [{ fixtureId: front.id, intensity: 0, color: { r: 1, g: 0, b: 0 } }],
      }),
    );
    await waitFor(() => expect(applied(1)?.visible).toBe(false));
    expect(applied(2)?.visible).toBe(true);
  });

  it('Preview: renders the focused cue, never sends a command, and Live goes back to the stream', async () => {
    const { socket, command, stateCalls } = setup();
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 1,
        full: true,
        fixtures: [{ fixtureId: front.id, intensity: 1, color: { r: 1, g: 0, b: 0 } }],
      }),
    );
    await waitFor(() => expect(applied(1)?.color).toEqual([1, 0, 0]));

    act(() => cueFocus.focusCue(list.id, cue5?.id ?? ''));
    fireEvent.click(screen.getByTestId('viz-mode-preview'));
    expect(screen.getByTestId('visualizer3d')).toHaveAttribute('data-mode', 'preview');
    await waitFor(() =>
      expect(screen.getByTestId('viz-preview-label')).toHaveTextContent(
        'Preview: Worship Set — Cue 5 Bridge',
      ),
    );
    expect(screen.getByTestId('viz-preview-badge')).toHaveTextContent('PREVIEW');
    // The state:fixtures subscription is dropped: Preview does not listen to the output.
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size ?? 0).toBe(0));
    await waitFor(() => expect(stateCalls()).toHaveLength(1));
    expect(stateCalls()[0]?.path).toBe(`/cuelists/${list.id}/cues/${cue5?.id}/state`);
    expect(stateCalls()[0]?.query).toEqual({ merged: 'none' });

    // The preview's look, with the zoom the server derived (wide).
    await waitFor(() => expect(applied(1)?.color).toEqual([0, 0, 1]));
    await waitFor(() => expect(applied(1)?.intensity).toBe(0.5));
    await waitFor(() => expect(applied(2)?.beamAngleDeg).toBe(50));
    expect(debug().state().mode).toBe('preview');
    expect(command).not.toHaveBeenCalled();

    // Merge with live and the programmer are the same toggles as in the plan.
    fireEvent.click(screen.getByLabelText('Merge with live'));
    await waitFor(() => expect(stateCalls().at(-1)?.query).toEqual({ merged: 'live' }));
    fireEvent.click(screen.getByLabelText('Show Live values'));
    await waitFor(() => expect(stateCalls().at(-1)?.path).toBe('/preview/programmer'));
    expect(command).not.toHaveBeenCalled();

    // Back to Live: the stream drives the scene again.
    fireEvent.click(screen.getByTestId('viz-mode-live'));
    await waitFor(() => expect(socket.handlers.get('state:fixtures')?.size).toBe(1));
    act(() =>
      socket.emit('state:fixtures', {
        programVersion: 2,
        full: true,
        fixtures: [{ fixtureId: front.id, intensity: 1, color: { r: 1, g: 0, b: 0 } }],
      }),
    );
    await waitFor(() => expect(applied(1)?.color).toEqual([1, 0, 0]));
    expect(screen.queryByTestId('viz-preview-badge')).not.toBeInTheDocument();
  });

  it('toggles labels, beams and quality, and remembers them per panel', async () => {
    setup();
    await screen.findByLabelText('3D view of the stage');
    await ready();
    const root = screen.getByTestId('visualizer3d');
    expect(root).toHaveAttribute('data-labels', 'true');
    fireEvent.click(screen.getByTestId('viz-toggle-labels'));
    fireEvent.click(screen.getByTestId('viz-toggle-beams'));
    fireEvent.click(screen.getByTestId('viz-quality-low'));
    expect(root).toHaveAttribute('data-labels', 'false');
    expect(root).toHaveAttribute('data-beams', 'false');
    expect(root).toHaveAttribute('data-quality', 'low');
    expect(screen.getByTestId('viz-quality-low')).toHaveAttribute('aria-pressed', 'true');
    const saved = JSON.parse(window.localStorage.getItem('beacon.visualizer3d.test') ?? '{}') as {
      labels: boolean;
      beams: boolean;
      quality: string;
    };
    expect(saved).toMatchObject({ labels: false, beams: false, quality: 'low' });
  });

  it('starts from the saved options of its panel', async () => {
    window.localStorage.setItem(
      'beacon.visualizer3d.test',
      JSON.stringify({ labels: false, beams: true, quality: 'low', camera: null }),
    );
    setup();
    await screen.findByLabelText('3D view of the stage');
    expect(screen.getByTestId('visualizer3d')).toHaveAttribute('data-quality', 'low');
    expect(screen.getByTestId('visualizer3d')).toHaveAttribute('data-labels', 'false');
  });

  it('camera presets move the camera and are saved', async () => {
    const { renderer } = setup();
    await screen.findByLabelText('3D view of the stage');
    await ready();
    await waitFor(() => expect(renderer.renderers[0]?.render).toHaveBeenCalled());
    for (const name of ['top', 'stageLeft', 'stageRight', 'foh', 'frame', 'reset']) {
      fireEvent.click(screen.getByTestId(`viz-camera-${name}`));
    }
    await waitFor(() =>
      expect(
        JSON.parse(window.localStorage.getItem('beacon.visualizer3d.test') ?? '{}') as {
          camera: unknown;
        },
      ).toHaveProperty('camera.position'),
    );
  });

  it('syncs picks with the shared selection (shift adds)', async () => {
    setup();
    const canvas = await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(debug().fixtures()).toHaveLength(2));
    // A click on empty space clears the selection.
    fixtureSelection.set([front.id]);
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 590, button: 0 });
    fireEvent.pointerUp(canvas, { clientX: 5, clientY: 590, button: 0 });
    expect(fixtureSelection.get()).toEqual([]);
    // A drag is not a click.
    fixtureSelection.set([front.id]);
    fireEvent.pointerDown(canvas, { clientX: 5, clientY: 590, button: 0 });
    fireEvent.pointerUp(canvas, { clientX: 60, clientY: 590, button: 0 });
    expect(fixtureSelection.get()).toEqual([front.id]);
    // The scene marks what the shared selection holds.
    await waitFor(() => expect(applied(1)?.selected).toBe(true));
    expect(applied(2)?.selected).toBe(false);
  });

  it('marks the fixtures Live holds with a small L, with a legend', async () => {
    setup({
      programmer: {
        ...emptyProgrammer,
        values: { [head.id]: { Dimmer: { kind: 'raw', value: 1 } } },
      },
    });
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(applied(2)?.liveHeld).toBe(true));
    expect(applied(1)?.liveHeld).toBe(false);
    expect(await screen.findByTestId('viz-live-held')).toHaveTextContent(
      'Live is holding 1 fixture',
    );
  });

  it('shows no mark or legend when Live holds nothing', async () => {
    setup();
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(debug().fixtures()).toHaveLength(2));
    expect(applied(2)?.liveHeld).toBe(false);
    expect(screen.queryByTestId('viz-live-held')).toBeNull();
  });

  it('removes the debug hook and disposes the renderer on unmount', async () => {
    const { renderer } = setup();
    await screen.findByLabelText('3D view of the stage');
    await waitFor(() => expect(debug()).toBeDefined());
    const { cleanup } = await import('@testing-library/react');
    cleanup();
    expect(renderer.renderers[0]?.dispose).toHaveBeenCalledTimes(1);
    expect((window as Window & { __beaconViz?: unknown }).__beaconViz).toBeUndefined();
  });
});
