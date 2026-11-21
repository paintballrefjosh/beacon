import { venuePlanSchema, venueSceneSchema } from '@beacon/core';
import type { Role } from '@beacon/core';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useAuth } from '../src/api/session.js';
import type { VizDebugApi } from '../src/lib/viz/debug.js';
import type { RendererLike } from '../src/lib/viz/three/visualizer-scene.js';
import { VisualizerView } from '../src/panels/viz/visualizer-view.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const MODEL_ID = '6f1c7f0e-0f6c-4a0e-9a3b-3c7a0a9a1b11';
const profile = makeProfile(['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']);
const par = makeFixture(profile, 1, { name: 'Front L', position: { x: -2, y: 3, z: 5 } });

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

afterEach(() => window.localStorage.clear());

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

const rendererFactory = (canvas: HTMLCanvasElement): RendererLike => ({
  domElement: canvas,
  setPixelRatio: vi.fn(),
  setSize: vi.fn(),
  setClearColor: vi.fn(),
  render: vi.fn(),
  dispose: vi.fn(),
});

function setup(options: { role?: Role; fixtures?: unknown[]; withModel?: boolean } = {}) {
  const scene = venueSceneSchema.parse(
    options.withModel ? { model: { modelId: MODEL_ID, name: 'Sanctuary.glb' } } : {},
  );
  const client = fakeClient({
    me: () => Promise.resolve(makeMe(options.role ?? 'admin')),
    baseUrl: '',
    token: undefined,
    venueScene: () => Promise.resolve(scene),
    roomModelUrl: (id: string) => `/model/${id}`,
    request: (_method: string, path: string) => {
      if (path === '/fixtures') return Promise.resolve(options.fixtures ?? [par]);
      if (path === '/profiles') return Promise.resolve([profile]);
      return Promise.resolve(venuePlanSchema.parse({}));
    },
  });
  renderWithProviders(
    <Authed>
      <VisualizerView panelId="scene-ui" rendererFactory={rendererFactory} />
    </Authed>,
    { client, socket: new FakeSocket() },
  );
}

const ready = () =>
  waitFor(() => expect(screen.getByTestId('visualizer3d')).toHaveAttribute('data-ready', 'true'));

describe('3D view: room model and scene entry points', () => {
  it('shows the room model name and a Scene button that opens the settings', async () => {
    const user = userEvent.setup();
    setup({ withModel: true });
    await ready();
    expect(await screen.findByTestId('viz-room-name')).toHaveTextContent('Room: Sanctuary.glb');
    await user.click(screen.getByTestId('viz-scene-open'));
    expect(await screen.findByRole('dialog', { name: 'Room & scene' })).toBeInTheDocument();
    expect(await screen.findByTestId('scene-name')).toHaveValue('Sanctuary.glb');
  });

  it('exposes the room state on the debug hook', async () => {
    setup({ withModel: true });
    await ready();
    const api = (window as Window & { __beaconViz?: VizDebugApi }).__beaconViz;
    await waitFor(() =>
      expect(api?.room()).toEqual({ loaded: false, name: 'Sanctuary.glb', bbox: null }),
    );
  });

  it('shows no room name without a model, and Scene still opens', async () => {
    setup();
    await ready();
    expect(screen.queryByTestId('viz-room-name')).not.toBeInTheDocument();
    expect(screen.getByTestId('viz-scene-open')).toBeInTheDocument();
  });

  it('hides Scene and Import from people who cannot edit the venue', async () => {
    setup({ role: 'operator', fixtures: [], withModel: true });
    await ready();
    expect(await screen.findByTestId('visualizer3d-empty')).toBeInTheDocument();
    expect(screen.getByTestId('viz-room-name')).toBeInTheDocument();
    expect(screen.queryByTestId('viz-scene-open')).not.toBeInTheDocument();
    expect(screen.queryByTestId('viz-import-mvr')).not.toBeInTheDocument();
  });

  it('offers Import MVR in the empty state for Admins', async () => {
    const user = userEvent.setup();
    setup({ fixtures: [] });
    await ready();
    const empty = await screen.findByTestId('visualizer3d-empty');
    expect(empty).toHaveTextContent('Nothing to draw yet');
    await user.click(screen.getByTestId('viz-import-mvr'));
    expect(await screen.findByRole('dialog', { name: 'Import from MVR' })).toBeInTheDocument();
  });
});
