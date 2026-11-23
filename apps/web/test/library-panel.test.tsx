import { BeaconError } from '@beacon/core';
import { createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { libraryPanel } from '../src/panels/library.js';
import { PATCH_DND_TYPE } from '../src/lib/patch-dnd.js';
import { patchAddStore } from '../src/state/patch-add.js';
import { profileEditorRequest } from '../src/state/profile-editor.js';
import { FakeRig, makeFixture, makeProfile, renderSignedIn } from './rig-helpers.js';

const LibraryPanel = libraryPanel.component;

const rogue = makeProfile({ manufacturer: 'Chauvet DJ', model: 'Rogue R2 Wash', shortName: 'R2' });
const venueProfile = makeProfile();
const KEY = 'ofl/chauvet-dj/rogue-r2-wash';

function rig() {
  const r = new FakeRig();
  r.profiles = [venueProfile];
  r.fixtures = [makeFixture(venueProfile, { number: 101, name: 'Front', universe: 1, address: 1 })];
  r.library.entries = [
    {
      key: KEY,
      source: 'ofl',
      manufacturer: 'Chauvet DJ',
      model: 'Rogue R2 Wash',
      categories: ['Moving Head'],
      modes: [
        { name: '3-channel', footprint: 3 },
        { name: '7-channel', footprint: 7 },
      ],
    },
  ];
  r.library.details[KEY] = {
    key: KEY,
    source: 'ofl',
    profile: rogue,
    license: {
      name: 'MIT',
      attribution: 'Open Fixture Library contributors',
      url: 'https://example.org/license',
    },
  };
  return r;
}

function containerApi() {
  return { panels: [], activeGroup: null, addPanel: vi.fn() };
}

function renderPanel(r: FakeRig, role: 'admin' | 'operator' | 'programmer' = 'admin') {
  const api = containerApi();
  const view = renderSignedIn(
    <LibraryPanel {...({ containerApi: api } as unknown as PanelProps)} />,
    { rig: r, role },
  );
  return { ...view, api };
}

beforeEach(() => {
  profileEditorRequest.clear();
  patchAddStore.reset();
});

describe('Fixture Library panel', () => {
  it('lists library fixtures and shows channels, modes and the license on selection', async () => {
    const user = userEvent.setup();
    renderPanel(rig());
    await user.click(await screen.findByRole('button', { name: /Rogue R2 Wash/ }));
    expect(
      await screen.findByRole('heading', { name: 'Chauvet DJ Rogue R2 Wash' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/MIT license/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Read the license' })).toHaveAttribute(
      'href',
      'https://example.org/license',
    );
    expect(screen.getByRole('tab', { name: /3-channel/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('ColorAdd_G')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /7-channel/ }));
    expect(screen.getByText('Shutter1Strobe')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '2 ranges' }));
    expect(screen.getByText('Strobe slow to fast')).toBeInTheDocument();
  });

  it('shows a friendly message when the library is not installed', async () => {
    const r = rig();
    r.library.available = false;
    r.library.entries = [];
    renderPanel(r);
    expect(await screen.findByText(/library is not installed on this server/)).toBeInTheDocument();
  });

  it('shows an empty-search message', async () => {
    const user = userEvent.setup();
    renderPanel(rig());
    await user.type(await screen.findByLabelText('Search'), 'zzzz');
    expect(await screen.findByText('No fixture types match your search.')).toBeInTheDocument();
  });

  it('lists the venue fixture types with how many fixtures use each', async () => {
    const user = userEvent.setup();
    renderPanel(rig());
    await user.click(await screen.findByRole('tab', { name: 'This venue' }));
    const item = await screen.findByRole('button', { name: /SlimPAR 56/ });
    expect(item).toHaveTextContent('Used by 1 fixture');
    await user.click(item);
    // In use: cannot be removed.
    expect(await screen.findByRole('button', { name: 'Remove from venue' })).toBeDisabled();
  });

  it('removes an unused venue fixture type after confirmation', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.fixtures = [];
    renderPanel(r);
    await user.click(await screen.findByRole('tab', { name: 'This venue' }));
    await user.click(await screen.findByRole('button', { name: /SlimPAR 56/ }));
    await user.click(await screen.findByRole('button', { name: 'Remove from venue' }));
    const dialog = await screen.findByRole('dialog');
    expect(r.callsOf('profile.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Remove from venue' }));
    await waitFor(() => expect(r.callsOf('profile.delete')).toHaveLength(1));
    expect(r.callsOf('profile.delete')[0]?.input).toEqual({ profileId: venueProfile.id });
  });

  it('"Edit a copy" hands an editable copy to the Profile Editor and opens it', async () => {
    const user = userEvent.setup();
    const { api } = renderPanel(rig());
    await user.click(await screen.findByRole('button', { name: /Rogue R2 Wash/ }));
    await user.click(await screen.findByRole('button', { name: 'Edit a copy' }));
    expect(api.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({ component: 'profileEditor' }),
    );
    const request = profileEditorRequest.get();
    expect(request?.kind).toBe('draft');
    if (request?.kind !== 'draft') return;
    expect(request.profile.model).toBe('Rogue R2 Wash');
    expect(request.profile.id).not.toBe(rogue.id);
    expect(request.profile.source).toBe('user');
  });

  it('opens Add fixtures with the selected library type', async () => {
    const user = userEvent.setup();
    renderPanel(rig());
    await user.click(await screen.findByRole('button', { name: /Rogue R2 Wash/ }));
    await user.click(await screen.findByRole('button', { name: 'Add fixtures…' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Chauvet DJ Rogue R2 Wash')).toBeInTheDocument();
  });

  it('lists the bundled library and the custom profiles, and can show only the custom ones', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.library.entries.push({
      key: 'user/acme/blinder',
      source: 'user',
      manufacturer: 'Acme',
      model: 'Mega Blinder',
      categories: ['Blinder'],
      modes: [{ name: 'default', footprint: 2 }],
    });
    renderPanel(r);
    const list = await screen.findByRole('list', { name: 'Library fixture types' });
    expect(await within(list).findByRole('button', { name: /Rogue R2 Wash/ })).toBeInTheDocument();
    const custom = within(list).getByRole('button', { name: /Mega Blinder/ });
    expect(custom).toHaveTextContent('Custom');
    expect(within(list).getByRole('button', { name: /Rogue R2 Wash/ })).not.toHaveTextContent(
      'Custom',
    );

    await user.click(screen.getByLabelText('Custom only'));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Rogue R2 Wash/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: /Mega Blinder/ })).toBeInTheDocument();
    const last = r.requestsTo('GET', '/library/search').at(-1);
    expect(last?.options).toMatchObject({ query: { source: 'user' } });

    await user.click(screen.getByLabelText('Custom only'));
    expect(await screen.findByRole('button', { name: /Rogue R2 Wash/ })).toBeInTheDocument();
  });

  it('searches by manufacturer and model', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.library.entries.push({
      key: 'user/acme/blinder',
      source: 'user',
      manufacturer: 'Acme',
      model: 'Mega Blinder',
      categories: ['Blinder'],
      modes: [{ name: 'default', footprint: 2 }],
    });
    renderPanel(r);
    await screen.findByRole('button', { name: /Rogue R2 Wash/ });
    await user.type(screen.getByLabelText('Search'), 'blinder');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Rogue R2 Wash/ })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: /Mega Blinder/ })).toBeInTheDocument();
  });

  it('"Use in patch" hands the type and the mode being looked at to the Add Fixtures panel', async () => {
    const user = userEvent.setup();
    const { api } = renderPanel(rig());
    await user.click(await screen.findByRole('button', { name: /Rogue R2 Wash/ }));
    await user.click(await screen.findByRole('tab', { name: /7-channel/ }));
    await user.click(screen.getByRole('button', { name: 'Use in patch' }));
    expect(patchAddStore.get()).toMatchObject({
      choice: { kind: 'library', key: KEY },
      modeIndex: 1,
    });
    expect(api.addPanel).toHaveBeenCalledWith(expect.objectContaining({ component: 'patchAdd' }));
  });

  it('"Use in patch" works for a type already in this venue too', async () => {
    const user = userEvent.setup();
    renderPanel(rig());
    await user.click(await screen.findByRole('tab', { name: 'This venue' }));
    await user.click(await screen.findByRole('button', { name: /SlimPAR 56/ }));
    await user.click(await screen.findByRole('button', { name: 'Use in patch' }));
    expect(patchAddStore.get()).toMatchObject({
      choice: { kind: 'venue', profileId: venueProfile.id },
      modeIndex: 0,
    });
  });

  it('lets an admin drag a type onto the grid, and gives viewers no patch actions', async () => {
    const user = userEvent.setup();
    const { unmount } = renderPanel(rig());
    const item = await screen.findByRole('button', { name: /Rogue R2 Wash/ });
    expect(item).toHaveAttribute('draggable', 'true');
    const store = new Map<string, string>();
    const event = createEvent.dragStart(item);
    Object.defineProperty(event, 'dataTransfer', {
      value: { setData: (k: string, v: string) => store.set(k, v), effectAllowed: 'none' },
    });
    fireEvent(item, event);
    expect(JSON.parse(store.get(PATCH_DND_TYPE) ?? '{}')).toEqual({
      kind: 'profile',
      choice: { kind: 'library', key: KEY },
      modeIndex: 0,
    });
    unmount();

    renderPanel(rig(), 'operator');
    const viewerItem = await screen.findByRole('button', { name: /Rogue R2 Wash/ });
    expect(viewerItem).toHaveAttribute('draggable', 'false');
    await user.click(viewerItem);
    await screen.findByRole('heading', { name: 'Chauvet DJ Rogue R2 Wash' });
    expect(screen.queryByRole('button', { name: 'Use in patch' })).not.toBeInTheDocument();
  });

  it('hides editing actions from viewers without library.edit', async () => {
    const user = userEvent.setup();
    renderPanel(rig(), 'operator');
    await user.click(await screen.findByRole('button', { name: /Rogue R2 Wash/ }));
    await screen.findByRole('heading', { name: 'Chauvet DJ Rogue R2 Wash' });
    expect(screen.queryByRole('button', { name: 'Edit a copy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Import fixture file…' })).not.toBeInTheDocument();
  });
});

describe('Import flow', () => {
  const file = () =>
    new File(['<FixtureType/>'], 'rogue.qxf', { type: 'application/octet-stream' });

  async function startImport(r: FakeRig) {
    const user = userEvent.setup();
    const view = renderPanel(r);
    await user.click(await screen.findByRole('button', { name: 'Import fixture file…' }));
    const input = await screen.findByTestId('import-file-input');
    return { user, view, input };
  }

  it('converts a file, shows warnings and the profile, then adds it to the venue', async () => {
    const r = rig();
    r.importResult = {
      profile: rogue,
      warnings: ['Channel 5 has no name'],
      format: 'qlcplus',
      categories: ['Moving Head'],
    };
    r.on('profile.add', () => ({ profile: rogue, created: true }));
    const { user, input } = await startImport(r);
    await user.upload(input, file());
    expect(await screen.findByText(/rogue.qxf was read as a QLC\+ file/)).toBeInTheDocument();
    expect(screen.getByText('1 thing to check')).toBeInTheDocument();
    expect(screen.getByText('Channel 5 has no name')).toBeInTheDocument();
    const request = r.requestsTo('POST', '/library/import')[0];
    expect(request?.options).toMatchObject({
      contentType: 'application/octet-stream',
      query: { filename: 'rogue.qxf' },
    });
    // Nothing is saved until a choice is made.
    expect(r.callsOf('profile.add')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Add to this venue' }));
    await waitFor(() => expect(r.callsOf('profile.add')).toHaveLength(1));
    expect(r.callsOf('profile.add')[0]?.input).toMatchObject({ model: 'Rogue R2 Wash' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('saves to the user library', async () => {
    const r = rig();
    r.importResult = { profile: rogue, warnings: [], format: 'gdtf', categories: [] };
    const { user, input } = await startImport(r);
    await user.upload(input, file());
    await user.click(await screen.findByRole('button', { name: 'Save to my library' }));
    await waitFor(() => expect(r.requestsTo('POST', '/library/user')).toHaveLength(1));
    expect(r.requestsTo('POST', '/library/user')[0]?.options).toMatchObject({
      body: { profile: { model: 'Rogue R2 Wash' } },
    });
  });

  it('"Edit first" passes the converted profile to the editor', async () => {
    const r = rig();
    r.importResult = { profile: rogue, warnings: [], format: 'gdtf', categories: [] };
    const { user, input, view } = await startImport(r);
    await user.upload(input, file());
    await user.click(await screen.findByRole('button', { name: 'Edit first…' }));
    expect(profileEditorRequest.get()?.kind).toBe('draft');
    expect(view.api.addPanel).toHaveBeenCalled();
  });

  it('explains a file that cannot be read and lets the user pick another', async () => {
    const r = rig();
    r.importError = BeaconError.validation('Unsupported fixture file');
    const { user, input } = await startImport(r);
    await user.upload(input, file());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not read rogue.qxf: Unsupported fixture file');
    expect(screen.getByRole('button', { name: 'Pick another file' })).toBeInTheDocument();
    expect(r.callsOf('profile.add')).toHaveLength(0);
  });
});
