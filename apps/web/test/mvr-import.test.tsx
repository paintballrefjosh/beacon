/* eslint-disable @typescript-eslint/require-await -- act() callbacks are async to flush effects */
import { BeaconError } from '@beacon/core';
import type { MvrImportResult, MvrPreview } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuth } from '../src/api/session.js';
import { MvrImportDialog } from '../src/panels/mvr/mvr-import-dialog.js';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import { FakeXhr } from './fake-xhr.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';

const UPLOAD_ID = '0b2f5f6e-52f0-4f1d-9f3a-2f7e6d5c4b3a';

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

const fixture = (n: number, extra: Partial<MvrPreview['fixtures'][number]> = {}) => ({
  uuid: `uuid-${n}`,
  name: `Spot ${n}`,
  number: 100 + n,
  layer: 'Lighting',
  profile: { status: 'imported' as const, name: 'Acme Gobo Spot', gdtfSpec: 'Acme@Gobo Spot@1' },
  mode: { name: 'Standard', found: true },
  action: 'add' as const,
  patch: { universe: 1, address: 1 + (n - 1) * 2 },
  position: { x: n, y: 2, z: 6 },
  rotation: { x: 0, y: 0, z: 0 },
  ...extra,
});

function previewOf(overrides: Partial<MvrPreview> = {}): MvrPreview {
  const fixtures = overrides.fixtures ?? [
    fixture(1),
    fixture(2, {
      patch: null,
      conflict: 'Overlaps Spot 1 at 1.001-002',
    }),
    fixture(3, {
      profile: { status: 'matched', name: 'Chauvet SlimPAR' },
      mode: { name: 'Wide', found: false },
    }),
    fixture(4, {
      profile: { status: 'missing', gdtfSpec: 'Ghost@Lamp@1' },
      action: 'skip',
      skipReason: 'Ghost@Lamp@1 is not in the file or in the venue',
      patch: null,
    }),
  ];
  return {
    version: '1.6',
    fixtures,
    geometry: [
      {
        name: 'Truss',
        file: 'truss.glb',
        format: 'glb',
        instances: 2,
        bytes: 1000,
        status: 'used',
      },
      {
        name: 'Stage',
        file: 'stage.3ds',
        format: '3ds',
        instances: 1,
        bytes: 500,
        status: 'skipped',
        reason: 'unsupported format (.3ds)',
      },
    ],
    warnings: ['Fixture "Spot 2" overlaps another and was left unpatched.'],
    summary: {
      fixtures: fixtures.length,
      add: 3,
      update: 0,
      skip: 1,
      profilesImported: 1,
      patchConflicts: 1,
      roomModel: false,
    },
    ...overrides,
  };
}

interface Options {
  importMvr?: (input: Record<string, unknown>) => Promise<unknown>;
}

function setup(options: Options = {}) {
  const importMvr = vi.fn(
    options.importMvr ??
      ((input: Record<string, unknown>) =>
        Promise.resolve({
          ...previewOf(),
          dryRun: input['dryRun'] === true,
          applied: input['dryRun'] !== true,
        } satisfies MvrImportResult)),
  );
  const openPanel = vi.fn();
  const onOpenChange = vi.fn();
  const client = fakeClient({
    me: () => Promise.resolve(makeMe('admin')),
    baseUrl: '',
    token: undefined,
    importMvr,
    // The lists the import refreshes.
    request: () => Promise.resolve([]),
  });
  renderWithProviders(
    <Authed>
      <PanelOpenerContext.Provider value={openPanel}>
        <MvrImportDialog open onOpenChange={onOpenChange} />
      </PanelOpenerContext.Provider>
    </Authed>,
    { client, socket: new FakeSocket() },
  );
  return { importMvr, openPanel, onOpenChange };
}

const upload = async (name = 'rig.mvr', preview: MvrPreview = previewOf()) => {
  const input = await screen.findByTestId('mvr-file');
  await act(async () => {
    fireEvent.change(input, { target: { files: [new File(['mvr'], name)] } });
  });
  await act(async () => {
    FakeXhr.last().respond(201, { uploadId: UPLOAD_ID, preview });
  });
  await screen.findByTestId('mvr-table');
};

beforeEach(() => FakeXhr.install());
afterEach(() => vi.unstubAllGlobals());

describe('MVR import wizard', () => {
  it('uploads the file with progress and shows the preview of the default options', async () => {
    setup();
    const input = await screen.findByTestId('mvr-file');
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['mvr'], 'rig.mvr')] } });
    });
    const xhr = FakeXhr.last();
    expect(xhr.url).toBe('/api/v1/venue/import/mvr?name=rig.mvr');
    expect(xhr.headers['content-type']).toBe('application/x-mvr');
    act(() => xhr.progress(25, 100));
    expect(await screen.findByTestId('mvr-upload-progress')).toHaveTextContent(
      'Uploading rig.mvr (25%)',
    );
    await act(async () => {
      xhr.respond(201, { uploadId: UPLOAD_ID, preview: previewOf() });
    });
    expect(await screen.findByTestId('mvr-table')).toBeInTheDocument();
    expect(screen.getByTestId('mvr-summary')).toHaveTextContent(
      '4 fixtures in the file: 3 to add, 0 to update, 1 skipped · 1 profile to import · 1 patch conflict',
    );
    expect(screen.getByText('MVR 1.6', { exact: false })).toBeInTheDocument();
    // The upload already carries the preview for the defaults: no dry run yet.
    expect(screen.getByTestId('mvr-import')).toHaveTextContent('Import 3 fixtures');
  });

  it('renders profile status, mode, patch, conflicts, warnings and geometry', async () => {
    setup();
    await upload();
    expect(screen.getByTestId('mvr-profile-101')).toHaveAttribute('data-status', 'imported');
    expect(screen.getByTestId('mvr-profile-101')).toHaveTextContent('From the file');
    expect(screen.getByTestId('mvr-profile-103')).toHaveTextContent('In this venue');
    const missing = screen.getByTestId('mvr-row-104');
    expect(within(missing).getByTestId('mvr-profile-104')).toHaveTextContent('Missing');
    expect(missing).toHaveTextContent('Ghost@Lamp@1 is not in the file or in the venue');
    expect(missing).toHaveAttribute('data-action', 'skip');
    // Patch addresses and the conflict highlight.
    expect(screen.getByTestId('mvr-row-101')).toHaveTextContent('1.001');
    const conflicted = screen.getByTestId('mvr-row-102');
    expect(conflicted).toHaveAttribute('data-conflict', 'true');
    expect(within(conflicted).getByTestId('mvr-conflict-102')).toHaveTextContent(
      'Overlaps Spot 1 at 1.001-002',
    );
    expect(conflicted).toHaveTextContent('Not patched');
    expect(screen.getByTestId('mvr-row-101')).not.toHaveAttribute('data-conflict');
    // A mode the profile does not have.
    expect(screen.getByTestId('mvr-row-103')).toHaveTextContent('Not found in the profile');
    // Position, warnings and the geometry list.
    expect(screen.getByTestId('mvr-row-103')).toHaveTextContent('3.0, 2.0, 6.0');
    expect(screen.getByTestId('mvr-warnings')).toHaveTextContent('overlaps another');
    const geometry = screen.getByTestId('mvr-geometry');
    expect(geometry).toHaveTextContent('Truss');
    expect(geometry).toHaveTextContent('Skipped: unsupported format (.3ds)');
    expect(geometry).toHaveTextContent('1 of 2 files usable');
  });

  it('runs a dry run with the new options whenever an option changes', async () => {
    const user = userEvent.setup();
    const { importMvr } = setup({
      importMvr: (input) =>
        Promise.resolve({
          ...previewOf({
            summary: {
              fixtures: 4,
              add: 0,
              update: input['fixtures'] === 'replace' ? 3 : 0,
              skip: 1,
              profilesImported: 0,
              patchConflicts: 0,
              roomModel: input['roomModel'] === true,
            },
          }),
          dryRun: true,
          applied: false,
        }),
    });
    await upload();
    await user.click(screen.getByTestId('mvr-fixtures-replace'));
    await waitFor(() => expect(importMvr).toHaveBeenCalledTimes(1));
    expect(importMvr.mock.calls[0]?.[0]).toEqual({
      uploadId: UPLOAD_ID,
      dryRun: true,
      fixtures: 'replace',
      patch: true,
      positions: true,
      roomModel: false,
    });
    await waitFor(() =>
      expect(screen.getByTestId('mvr-summary')).toHaveTextContent('0 to add, 3 to update'),
    );

    await user.click(screen.getByTestId('mvr-renumber'));
    const start = await screen.findByTestId('mvr-start');
    await user.clear(start);
    await user.type(start, '500');
    await user.click(screen.getByTestId('mvr-patch'));
    await user.click(screen.getByTestId('mvr-positions'));
    await user.click(screen.getByTestId('mvr-room-model'));
    await waitFor(() => expect(importMvr).toHaveBeenCalledTimes(2));
    expect(importMvr.mock.calls[1]?.[0]).toEqual({
      uploadId: UPLOAD_ID,
      dryRun: true,
      fixtures: 'replace',
      numbering: { start: 500 },
      patch: false,
      positions: false,
      roomModel: true,
    });
  });

  it('does not run a dry run for an invalid start number and blocks Import', async () => {
    const user = userEvent.setup();
    const { importMvr } = setup();
    await upload();
    await user.click(screen.getByTestId('mvr-renumber'));
    const start = await screen.findByTestId('mvr-start');
    await user.clear(start);
    expect(await screen.findByText('Enter a whole number from 1 to 999999.')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(importMvr).not.toHaveBeenCalled();
    expect(screen.getByTestId('mvr-import')).toBeDisabled();
  });

  it('disables the room model option when the file has no usable geometry', async () => {
    setup();
    await upload('rig.mvr', previewOf({ geometry: [] }));
    expect(screen.getByTestId('mvr-room-model')).toBeDisabled();
    expect(screen.getByText('The file has no 3D geometry Beacon can use')).toBeInTheDocument();
  });

  it('imports with the chosen options and offers the next steps', async () => {
    const user = userEvent.setup();
    const { importMvr, openPanel, onOpenChange } = setup({
      importMvr: (input) =>
        Promise.resolve({
          ...previewOf({
            summary: {
              fixtures: 4,
              add: 2,
              update: 1,
              skip: 1,
              profilesImported: 1,
              patchConflicts: 1,
              roomModel: input['roomModel'] === true,
            },
          }),
          dryRun: input['dryRun'] === true,
          applied: input['dryRun'] !== true,
        }),
    });
    await upload();
    await user.click(screen.getByTestId('mvr-room-model'));
    await waitFor(() => expect(importMvr).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('mvr-import')).toBeEnabled());
    await user.click(screen.getByTestId('mvr-import'));
    await screen.findByTestId('mvr-done');
    expect(importMvr).toHaveBeenCalledTimes(2);
    expect(importMvr.mock.calls[1]?.[0]).toEqual({
      uploadId: UPLOAD_ID,
      dryRun: false,
      fixtures: 'add',
      patch: true,
      positions: true,
      roomModel: true,
    });
    expect(screen.getByTestId('mvr-done-created')).toHaveTextContent('2 fixtures created');
    expect(screen.getByTestId('mvr-done-updated')).toHaveTextContent('1 fixture updated');
    expect(screen.getByTestId('mvr-done-skipped')).toHaveTextContent('1 fixture skipped');
    expect(screen.getByTestId('mvr-done-room')).toBeInTheDocument();

    await user.click(screen.getByTestId('mvr-open-3d'));
    expect(openPanel).toHaveBeenCalledWith('visualizer3d');
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await user.click(screen.getByTestId('mvr-open-patch'));
    expect(openPanel).toHaveBeenCalledWith('patch');
  });

  it('leaves Import off when there is nothing to import', async () => {
    setup();
    await upload(
      'rig.mvr',
      previewOf({
        fixtures: [fixture(1, { action: 'skip', patch: null })],
        geometry: [],
        summary: {
          fixtures: 1,
          add: 0,
          update: 0,
          skip: 1,
          profilesImported: 0,
          patchConflicts: 0,
          roomModel: false,
        },
      }),
    );
    expect(screen.getByTestId('mvr-import')).toBeDisabled();
  });

  it('asks to upload again when the upload has expired', async () => {
    const user = userEvent.setup();
    setup({
      importMvr: () =>
        Promise.reject(
          BeaconError.notFound('The uploaded MVR file was not found', { uploadId: UPLOAD_ID }),
        ),
    });
    await upload();
    await user.click(screen.getByTestId('mvr-fixtures-skip'));
    const expired = await screen.findByTestId('mvr-expired');
    expect(expired).toHaveTextContent('This upload has expired');
    expect(screen.getByTestId('mvr-import')).toBeDisabled();
    await user.click(within(expired).getByRole('button', { name: 'Choose another file' }));
    expect(await screen.findByTestId('mvr-choose')).toBeInTheDocument();
  });

  it('shows a refused import in plain language and stays on the review', async () => {
    const user = userEvent.setup();
    const { importMvr } = setup({
      importMvr: (input) =>
        input['dryRun'] === false
          ? Promise.reject(BeaconError.validation('The show is locked'))
          : Promise.resolve({ ...previewOf(), dryRun: true, applied: false }),
    });
    await upload();
    await user.click(screen.getByTestId('mvr-import'));
    expect(await screen.findByTestId('mvr-review-error')).toHaveTextContent('The show is locked');
    expect(importMvr).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mvr-import')).toBeEnabled();
  });

  it.each([
    ['rig.pdf', 3, 'That is not an MVR file'],
    ['rig.mvr', 0, 'That file is empty.'],
  ])('refuses %s (%i bytes) before sending it', async (name, size, message) => {
    setup();
    const input = await screen.findByTestId('mvr-file');
    const file = new File(['x'], name);
    Object.defineProperty(file, 'size', { value: size });
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    expect(await screen.findByTestId('mvr-choose-error')).toHaveTextContent(message);
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it('refuses an MVR over 100 MB and reports a server refusal', async () => {
    setup();
    const input = await screen.findByTestId('mvr-file');
    const big = new File(['x'], 'big.mvr');
    Object.defineProperty(big, 'size', { value: 101 * 1024 * 1024 });
    await act(async () => {
      fireEvent.change(input, { target: { files: [big] } });
    });
    expect(await screen.findByTestId('mvr-choose-error')).toHaveTextContent('100 MB limit');

    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['x'], 'rig.mvr')] } });
    });
    await act(async () => {
      FakeXhr.last().respond(400, {
        error: { code: 'VALIDATION', message: 'GeneralSceneDescription.xml is missing' },
      });
    });
    expect(await screen.findByTestId('mvr-choose-error')).toHaveTextContent(
      'Beacon cannot read this MVR file: GeneralSceneDescription.xml is missing',
    );
    // Back at the file chooser.
    expect(screen.getByTestId('mvr-choose')).toBeInTheDocument();
  });
});
