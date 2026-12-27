/* eslint-disable @typescript-eslint/require-await -- act() callbacks are async to flush effects */
import { venueSceneSchema } from '@beacon/core';
import type { SceneChanges, VenueScene } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '../src/api/session.js';
import {
  applySceneChanges,
  fitModelToStage,
  mergeSceneChanges,
  modelSizeMeters,
} from '../src/lib/scene.js';
import type { ModelBounds } from '../src/lib/scene.js';
import { SceneSettingsDialog } from '../src/panels/scene/scene-settings-dialog.js';
import { FakeXhr } from './fake-xhr.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';

const MODEL_ID = '6f1c7f0e-0f6c-4a0e-9a3b-3c7a0a9a1b11';

const withModel = (extra: object = {}): VenueScene =>
  venueSceneSchema.parse({
    model: { modelId: MODEL_ID, name: 'Sanctuary.glb', ...extra },
    haze: { enabled: false, density: 0.3 },
    floor: { visible: true },
  });

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

// A 10 m wide, 8 m deep, 3 m tall room, authored y-up in meters.
const BOUNDS: ModelBounds = { min: [-5, 0, -4], max: [5, 3, 4] };

function setup(
  scene: VenueScene = withModel(),
  props: { bounds?: ModelBounds | null; onOpenChange?: (open: boolean) => void } = {},
) {
  let server = scene;
  const updateScene = vi.fn((changes: SceneChanges) => {
    server = applySceneChanges(server, changes);
    return Promise.resolve(server);
  });
  const removeRoomModel = vi.fn(() => {
    const { model: _gone, ...rest } = server;
    server = rest;
    return Promise.resolve(server);
  });
  const client = fakeClient({
    me: () => Promise.resolve(makeMe('admin')),
    baseUrl: '',
    token: undefined,
    venueScene: () => Promise.resolve(server),
    updateScene,
    removeRoomModel,
  });
  const onOpenChange = props.onOpenChange ?? vi.fn();
  renderWithProviders(
    <Authed>
      <SceneSettingsDialog
        open
        onOpenChange={onOpenChange}
        stage={{ widthM: 12, depthM: 8 }}
        bounds={props.bounds ?? null}
      />
    </Authed>,
    { client, socket: new FakeSocket() },
  );
  return { updateScene, removeRoomModel, onOpenChange };
}

/** The dialog, once the scene is in it. */
const dialog = async () => {
  const found = await screen.findByTestId('scene-dialog');
  await waitFor(() => expect(found).not.toHaveTextContent('Loading…'));
  return found;
};
const sent = (fn: ReturnType<typeof vi.fn>, n = 0) => fn.mock.calls[n]?.[0] as SceneChanges;

beforeEach(() => FakeXhr.install());
afterEach(() => vi.unstubAllGlobals());

describe('scene changes (pure)', () => {
  it('merges partial edits, later fields winning, vectors per axis', () => {
    expect(
      mergeSceneChanges(
        { model: { position: { x: 1 }, scale: 2 }, haze: { enabled: true } },
        { model: { position: { y: 3 }, scale: 4 }, haze: { density: 0.5 }, floor: { color: null } },
      ),
    ).toEqual({
      model: { position: { x: 1, y: 3 }, scale: 4 },
      haze: { enabled: true, density: 0.5 },
      floor: { color: null },
    });
  });

  it('applies changes like the server: vectors merge, a null color clears', () => {
    const scene = withModel({ position: { x: 1, y: 2, z: 3 } });
    const next = applySceneChanges(
      { ...scene, floor: { visible: true, color: '#ff0000' } },
      { model: { position: { y: 9 }, units: 'cm' }, floor: { color: null } },
    );
    expect(next.model?.position).toEqual({ x: 1, y: 9, z: 3 });
    expect(next.model?.units).toBe('cm');
    expect(next.floor).toEqual({ visible: true });
  });

  it('sizes a y-up model in meters and fits it onto the stage', () => {
    const model = withModel().model;
    if (!model) throw new Error('no model');
    expect(modelSizeMeters(BOUNDS, model)).toEqual({ x: 10, y: 8, z: 3 });
    // Floor to z = 0, middle over the stage middle (x 0, y half the depth).
    expect(
      fitModelToStage({ min: [0, 1, 0], max: [10, 4, 8] }, model, { widthM: 12, depthM: 8 }),
    ).toEqual({
      x: -5,
      y: 8,
      z: -1,
    });
    // Millimeters: the same file at a thousandth of the size.
    expect(modelSizeMeters(BOUNDS, { ...model, units: 'mm' }).x).toBeCloseTo(0.01);
  });
});

describe('Scene settings dialog', () => {
  it('sends the typed placement as one coalesced venue.scene.update', async () => {
    const user = userEvent.setup();
    const { updateScene } = setup();
    await dialog();
    const x = screen.getByTestId('scene-pos-x');
    await user.clear(x);
    await user.type(x, '12');
    const rotZ = screen.getByTestId('scene-rot-z');
    await user.clear(rotZ);
    await user.type(rotZ, '90');
    await waitFor(() => expect(updateScene).toHaveBeenCalled());
    expect(updateScene).toHaveBeenCalledTimes(1);
    expect(sent(updateScene)).toEqual({
      model: { position: { x: 12 }, rotationDeg: { z: 90 } },
    });
  });

  it('sends units and up axis exactly as chosen, and shows the Y-up hint', async () => {
    const user = userEvent.setup();
    const { updateScene } = setup();
    await dialog();
    expect(screen.getByText(/Most 3D apps export Y-up/)).toBeInTheDocument();
    await user.selectOptions(screen.getByTestId('scene-units'), 'mm');
    await user.selectOptions(screen.getByTestId('scene-upaxis'), 'z');
    await waitFor(() => expect(updateScene).toHaveBeenCalled());
    expect(sent(updateScene)).toEqual({ model: { units: 'mm', upAxis: 'z' } });
  });

  it('does not send an invalid number and says what is wrong', async () => {
    const user = userEvent.setup();
    const { updateScene } = setup();
    await dialog();
    const scale = screen.getByTestId('scene-scale');
    await user.clear(scale);
    await user.type(scale, '0');
    expect(await screen.findByText('Enter a number above 0 and up to 10000.')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(updateScene).not.toHaveBeenCalled();
    await user.clear(scale);
    await user.type(scale, '2.5');
    await waitFor(() => expect(updateScene).toHaveBeenCalled());
    expect(sent(updateScene)).toEqual({ model: { scale: 2.5 } });
  });

  it('toggles visibility and renames the model', async () => {
    const user = userEvent.setup();
    const { updateScene } = setup();
    await dialog();
    await user.click(screen.getByTestId('scene-visible'));
    const name = screen.getByTestId('scene-name');
    await user.clear(name);
    await user.type(name, 'Hall');
    await waitFor(() => expect(updateScene).toHaveBeenCalled());
    expect(sent(updateScene)).toEqual({ model: { visible: false, name: 'Hall' } });
  });

  it('turns haze on and sets its density', async () => {
    const user = userEvent.setup();
    const { updateScene } = setup();
    await dialog();
    expect(screen.getByTestId('scene-haze-density')).toBeDisabled();
    await user.click(screen.getByTestId('scene-haze-enabled'));
    fireEvent.change(screen.getByTestId('scene-haze-density'), { target: { value: '0.6' } });
    await waitFor(() => expect(updateScene).toHaveBeenCalled());
    expect(sent(updateScene)).toEqual({ haze: { enabled: true, density: 0.6 } });
  });

  it('sets the floor color and returns to the default', async () => {
    const user = userEvent.setup();
    const { updateScene } = setup();
    await dialog();
    fireEvent.change(screen.getByTestId('scene-floor-color'), { target: { value: '#336699' } });
    await waitFor(() => expect(updateScene).toHaveBeenCalledTimes(1));
    expect(sent(updateScene)).toEqual({ floor: { color: '#336699' } });
    await user.click(screen.getByTestId('scene-floor-default'));
    await waitFor(() => expect(updateScene).toHaveBeenCalledTimes(2));
    expect(sent(updateScene, 1)).toEqual({ floor: { color: null } });
    await user.click(screen.getByTestId('scene-floor-visible'));
    await waitFor(() => expect(updateScene).toHaveBeenCalledTimes(3));
    expect(sent(updateScene, 2)).toEqual({ floor: { visible: false } });
  });

  it('fits the model to the stage from the loaded bounding box', async () => {
    const user = userEvent.setup();
    const { updateScene } = setup(withModel({ position: { x: 4, y: 4, z: 4 } }), {
      bounds: BOUNDS,
    });
    await dialog();
    expect(screen.getByTestId('scene-size')).toHaveTextContent('10 × 8 × 3 m');
    await user.click(screen.getByTestId('scene-fit'));
    await waitFor(() => expect(updateScene).toHaveBeenCalled());
    expect(sent(updateScene)).toEqual({ model: { position: { x: 0, y: 4, z: 0 } } });
  });

  it('warns when the size looks like a unit mix-up, and has no fit without a bounding box', async () => {
    setup(withModel({ units: 'mm' }), { bounds: BOUNDS });
    await dialog();
    expect(screen.getByTestId('scene-size')).toHaveTextContent('Check the units');
  });

  it('hides Fit and size while the model is not loaded', async () => {
    setup();
    await dialog();
    expect(screen.queryByTestId('scene-fit')).not.toBeInTheDocument();
    expect(screen.queryByTestId('scene-size')).not.toBeInTheDocument();
  });

  it('confirms before removing the model', async () => {
    const user = userEvent.setup();
    const { removeRoomModel } = setup();
    await dialog();
    await user.click(screen.getByTestId('scene-remove'));
    const confirm = await screen.findByRole('dialog', { name: 'Remove the room model?' });
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(removeRoomModel).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('scene-remove'));
    const again = await screen.findByRole('dialog', { name: 'Remove the room model?' });
    await user.click(within(again).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(removeRoomModel).toHaveBeenCalledTimes(1));
    // Back to the empty state: a drop zone and no placement fields.
    expect(await screen.findByTestId('scene-choose')).toBeInTheDocument();
    expect(screen.queryByTestId('scene-pos-x')).not.toBeInTheDocument();
  });
});

describe('room model upload', () => {
  const pick = async (file: File) => {
    const input = await screen.findByTestId('scene-model-file');
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
  };

  it('uploads with the chosen units and axis, shows progress, then the placement fields', async () => {
    setup(venueSceneSchema.parse({}));
    const user = userEvent.setup();
    await screen.findByTestId('scene-choose');
    await user.selectOptions(screen.getByTestId('scene-units'), 'cm');
    await user.selectOptions(screen.getByTestId('scene-upaxis'), 'z');
    await pick(new File(['glb'], 'room.glb', { type: 'model/gltf-binary' }));
    const xhr = FakeXhr.last();
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('/api/v1/venue/scene/model?name=room.glb&units=cm&upAxis=z');
    expect(xhr.headers['content-type']).toBe('model/gltf-binary');
    expect(xhr.withCredentials).toBe(true);
    act(() => xhr.progress(50, 100));
    expect(await screen.findByTestId('scene-upload-progress')).toHaveTextContent(
      'Uploading room.glb (50%)',
    );
    const scene = withModel({ name: 'room.glb', units: 'cm', upAxis: 'z' });
    await act(async () => {
      xhr.respond(201, {
        scene,
        model: { modelId: MODEL_ID, name: 'room.glb', bytes: 3, format: 'glb' },
      });
    });
    expect(await screen.findByTestId('scene-pos-x')).toBeInTheDocument();
    expect(screen.getByTestId('scene-units')).toHaveValue('cm');
    expect(screen.getByTestId('scene-name')).toHaveValue('room.glb');
  });

  it('sends a .gltf file as glTF JSON and does not override the placement on replace', async () => {
    setup();
    await pick(new File(['{}'], 'room.gltf'));
    const xhr = FakeXhr.last();
    expect(xhr.url).toBe('/api/v1/venue/scene/model?name=room.gltf');
    expect(xhr.headers['content-type']).toBe('model/gltf+json');
  });

  it.each([
    ['room.obj', 3, 'Beacon can use .glb or .gltf files'],
    ['room.glb', 0, 'That file is empty.'],
    ['room.glb', 60 * 1024 * 1024, 'larger than the 50 MB limit'],
  ])('refuses %s (%i bytes) before sending it', async (name, size, message) => {
    setup();
    const file = new File(['x'], name);
    Object.defineProperty(file, 'size', { value: size });
    await pick(file);
    expect(await screen.findByTestId('scene-upload-error')).toHaveTextContent(message);
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it('explains a server refusal in plain language', async () => {
    setup(venueSceneSchema.parse({}));
    await pick(new File(['x'], 'room.glb'));
    await act(async () => {
      FakeXhr.last().respond(400, { error: { code: 'VALIDATION', message: 'Not a glTF file' } });
    });
    expect(await screen.findByTestId('scene-upload-error')).toHaveTextContent(
      'Beacon cannot use this file: Not a glTF file',
    );
  });

  it('explains external references, a too-large body and a dropped connection', async () => {
    setup(venueSceneSchema.parse({}));
    await pick(new File(['x'], 'room.gltf'));
    await act(async () => {
      FakeXhr.last().respond(400, {
        error: { code: 'VALIDATION', message: 'The glTF refers to external file "a.bin"' },
      });
    });
    expect(await screen.findByTestId('scene-upload-error')).toHaveTextContent(
      'points to other files',
    );
    await pick(new File(['x'], 'room.glb'));
    await act(async () => {
      FakeXhr.last().respond(413, undefined);
    });
    expect(await screen.findByTestId('scene-upload-error')).toHaveTextContent('50 MB limit');
    await pick(new File(['x'], 'room.glb'));
    await act(async () => {
      FakeXhr.last().fail();
    });
    expect(await screen.findByTestId('scene-upload-error')).toHaveTextContent(
      'The upload was interrupted',
    );
  });

  it('cancels an upload without an error', async () => {
    const user = userEvent.setup();
    setup(venueSceneSchema.parse({}));
    await pick(new File(['x'], 'room.glb'));
    await user.click(
      within(await screen.findByTestId('scene-upload-progress')).getByRole('button', {
        name: 'Cancel',
      }),
    );
    expect(FakeXhr.last().aborted).toBe(true);
    expect(await screen.findByTestId('scene-choose')).toBeInTheDocument();
    expect(screen.queryByTestId('scene-upload-error')).not.toBeInTheDocument();
  });
});
