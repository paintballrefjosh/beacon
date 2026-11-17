import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { profileEditorPanel } from '../src/panels/profile-editor.js';
import { profileEditorRequest } from '../src/state/profile-editor.js';
import { FakeRig, makeFixture, makeProfile, renderSignedIn } from './rig-helpers.js';

const ProfileEditor = profileEditorPanel.component;
const props = {} as PanelProps;

const profile = makeProfile();
const fixture = makeFixture(profile, { number: 101, name: 'Front 1', universe: 2, address: 20 });

function rig() {
  const r = new FakeRig();
  r.profiles = [profile];
  r.fixtures = [fixture];
  return r;
}

beforeEach(() => profileEditorRequest.clear());

async function openVenue(r: FakeRig, role: 'admin' | 'programmer' = 'admin') {
  const view = renderSignedIn(<ProfileEditor {...props} />, { rig: r, role });
  await screen.findByRole('combobox', { name: 'Fixture type' });
  act(() => profileEditorRequest.openVenueProfile(profile.id));
  await screen.findByLabelText('Model');
  return view;
}

describe('Profile Editor', () => {
  it('starts with a friendly empty state and can begin a new fixture type', async () => {
    const user = userEvent.setup();
    renderSignedIn(<ProfileEditor {...props} />, { rig: rig() });
    expect(
      await screen.findByText(/Pick a fixture type of this venue to edit/),
    ).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'New fixture type' })[0]!);
    expect(await screen.findByLabelText('Model')).toHaveValue('New fixture');
    expect(screen.getByText(/not part of the venue yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add to this venue' })).toBeEnabled();
  });

  it('opens a venue profile and warns how many fixtures use it', async () => {
    await openVenue(rig());
    expect(screen.getByLabelText('Model')).toHaveValue('SlimPAR 56');
    expect(screen.getByText(/1 fixture in this venue uses this type/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  });

  it('saves edits with profile.update (only the editable fields)', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.on('profile.update', (input) => ({
      profile: { ...profile, model: 'SlimPAR 57' },
      warnings: [],
      input,
    }));
    await openVenue(r);
    const model = screen.getByLabelText('Model');
    await user.clear(model);
    await user.type(model, 'SlimPAR 57');
    expect(screen.getByText('You have changes that are not saved.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(r.callsOf('profile.update')).toHaveLength(1));
    const input = r.callsOf('profile.update')[0]?.input as {
      profileId: string;
      changes: Record<string, unknown>;
    };
    expect(input.profileId).toBe(profile.id);
    expect(Object.keys(input.changes).sort()).toEqual([
      'manufacturer',
      'model',
      'modes',
      'revision',
      'shortName',
    ]);
    expect(input.changes['model']).toBe('SlimPAR 57');
  });

  it('adds a channel and grows the footprint', async () => {
    const user = userEvent.setup();
    await openVenue(rig());
    await user.click(screen.getByRole('button', { name: 'Add channel' }));
    expect(screen.getByLabelText('What channel 4 does')).toHaveValue('Dimmer');
    expect(screen.getByLabelText('Channels used')).toHaveValue(4);
  });

  it('blocks saving and explains where the problem is when channels overlap', async () => {
    const user = userEvent.setup();
    const r = rig();
    await openVenue(r);
    const channel = screen.getByLabelText('DMX channel 2');
    await user.clear(channel);
    await user.type(channel, '1');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Fix 1 thing before saving');
    expect(alert).toHaveTextContent('Mode “3-channel” › channel 1 › offset');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(r.callsOf('profile.update')).toHaveLength(0);
    // Fixing it clears the error.
    await user.clear(channel);
    await user.type(channel, '2');
    await waitFor(() => expect(screen.queryByText(/Fix 1 thing/)).not.toBeInTheDocument());
  });

  it('edits capability ranges and flags gaps without blocking', async () => {
    const user = userEvent.setup();
    await openVenue(rig());
    await user.click(screen.getByRole('tab', { name: /7-channel/ }));
    await user.click(screen.getByRole('button', { name: 'Ranges of channel 5 (2)' }));
    const group = screen.getByRole('group', { name: 'Ranges of channel 5' });
    const to = within(group).getByLabelText('End of range 2');
    await user.clear(to);
    await user.type(to, '200');
    expect(within(group).getByText('Values 201 to 255 have no range.')).toBeInTheDocument();
    await user.click(within(group).getByRole('button', { name: 'Add range' }));
    expect(within(group).getByLabelText('Name of range 3')).toHaveValue('New range');
  });

  it('revert restores the saved profile', async () => {
    const user = userEvent.setup();
    await openVenue(rig());
    const model = screen.getByLabelText('Model');
    await user.type(model, ' X');
    await user.click(screen.getByRole('button', { name: 'Undo my edits' }));
    expect(screen.getByLabelText('Model')).toHaveValue('SlimPAR 56');
  });

  it('keeps a draft from the library out of the venue until "Add to this venue"', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.on('profile.add', (input) => ({ profile: input, created: true }));
    renderSignedIn(<ProfileEditor {...props} />, { rig: r });
    await screen.findByRole('combobox', { name: 'Fixture type' });
    act(() =>
      profileEditorRequest.openDraft(
        { ...makeProfile({ model: 'Imported Thing' }) },
        'Imported from x.qxf.',
      ),
    );
    expect(await screen.findByDisplayValue('Imported Thing')).toBeInTheDocument();
    expect(screen.getByText('Imported from x.qxf.')).toBeInTheDocument();
    expect(r.callsOf('profile.add')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Add to this venue' }));
    await waitFor(() => expect(r.callsOf('profile.add')).toHaveLength(1));
    expect(r.callsOf('profile.add')[0]?.input).toMatchObject({ model: 'Imported Thing' });
  });

  it('asks before throwing away unsaved edits when another fixture type is chosen', async () => {
    const user = userEvent.setup();
    const r = rig();
    const other = makeProfile({ model: 'Other' });
    r.profiles = [profile, other];
    await openVenue(r);
    await user.type(screen.getByLabelText('Model'), ' X');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Fixture type' }), other.id);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Discard unsaved changes?');
    await user.click(within(dialog).getByRole('button', { name: 'Discard changes' }));
    expect(await screen.findByDisplayValue('Other')).toBeInTheDocument();
  });

  it('is read-only for users who cannot edit the library', async () => {
    const r = rig();
    renderSignedIn(<ProfileEditor {...props} />, { rig: r, role: 'operator' });
    await screen.findByRole('combobox', { name: 'Fixture type' });
    act(() => profileEditorRequest.openVenueProfile(profile.id));
    await screen.findByLabelText('Model');
    expect(screen.getByLabelText('Model')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();
  });
});

describe('Live test', () => {
  async function startLive(r: FakeRig) {
    const user = userEvent.setup();
    const view = await openVenue(r);
    const select = screen.getByLabelText('Fixture to test');
    await user.selectOptions(select, fixture.id);
    await user.click(screen.getByRole('button', { name: 'Start live test' }));
    return { user, view };
  }

  it('needs an Admin account', async () => {
    await openVenue(rig(), 'programmer');
    expect(screen.getByText('Testing on a light needs an Admin account.')).toBeInTheDocument();
  });

  it('drives the channels at the fixture address and releases them all on stop', async () => {
    const r = rig();
    const { user } = await startLive(r);
    // Fixture is patched at 2.020: Red=20, Green=21, Blue=22 in universe 2.
    expect(screen.getByText('Sending to universe 2, addresses 20 to 22.')).toBeInTheDocument();
    const green = screen.getByLabelText('Level of ColorAdd_G · Green');
    fireEvent.change(green, { target: { value: '1000' } });
    await waitFor(() => expect(r.callsOf('output.setChannelTest')).toHaveLength(1));
    expect(r.callsOf('output.setChannelTest')[0]?.input).toEqual({
      universe: 2,
      channel: 21,
      value: 255,
    });
    expect(screen.getByRole('button', { name: 'Release ColorAdd_G · Green' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Release ColorAdd_R · Red' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Stop and release' }));
    await waitFor(() => expect(r.callsOf('output.setChannelTest')).toHaveLength(2));
    expect(r.callsOf('output.setChannelTest')[1]?.input).toEqual({
      universe: 2,
      channel: 21,
      value: null,
    });
  });

  it('throttles a fader drag to the last value', async () => {
    const r = rig();
    await startLive(r);
    const red = screen.getByLabelText('Level of ColorAdd_R · Red');
    fireEvent.change(red, { target: { value: '100' } });
    fireEvent.change(red, { target: { value: '500' } });
    fireEvent.change(red, { target: { value: '1000' } });
    await waitFor(() => expect(r.callsOf('output.setChannelTest').length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 120));
    const sent = r.callsOf('output.setChannelTest').map((c) => c.input['value']);
    expect(sent).toEqual([255]);
  });

  it('releases forced channels when the editor is closed', async () => {
    const r = rig();
    const { view } = await startLive(r);
    fireEvent.change(screen.getByLabelText('Level of ColorAdd_B · Blue'), {
      target: { value: '500' },
    });
    await waitFor(() => expect(r.callsOf('output.setChannelTest')).toHaveLength(1));
    view.unmount();
    await waitFor(() => expect(r.callsOf('output.setChannelTest')).toHaveLength(2));
    expect(r.callsOf('output.setChannelTest')[1]?.input).toEqual({
      universe: 2,
      channel: 22,
      value: null,
    });
  });

  it('names the active range of a channel and sends it at the right address', async () => {
    const r = rig();
    const user = userEvent.setup();
    await openVenue(r);
    await user.click(screen.getByRole('tab', { name: /7-channel/ }));
    await user.selectOptions(screen.getByLabelText('Fixture to test'), fixture.id);
    await user.click(screen.getByRole('button', { name: 'Start live test' }));
    fireEvent.change(screen.getByLabelText('Level of Shutter1Strobe'), {
      target: { value: '1000' },
    });
    await waitFor(() => expect(r.callsOf('output.setChannelTest')).toHaveLength(1));
    // The strobe channel is at offset 4 of the 7-channel mode, so 2.020 + 4 = address 24.
    expect(r.callsOf('output.setChannelTest')[0]?.input).toEqual({
      universe: 2,
      channel: 24,
      value: 255,
    });
    expect(screen.getByText('Strobe slow to fast')).toBeInTheDocument();
  });
});
