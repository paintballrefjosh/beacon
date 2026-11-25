import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { AddFixturesDialog } from '../src/panels/add-fixtures-dialog.js';
import { FakeRig, makeFixture, makeProfile, overlapError, renderSignedIn } from './rig-helpers.js';

const venueProfile = makeProfile();
const libraryProfile = makeProfile({
  manufacturer: 'Chauvet DJ',
  model: 'Rogue R2 Wash',
  shortName: 'R2',
});

function rig() {
  const r = new FakeRig();
  r.profiles = [venueProfile];
  r.fixtures = [
    makeFixture(venueProfile, { number: 101, name: 'Existing', universe: 1, address: 1 }),
  ];
  r.library.entries = [
    {
      key: 'ofl/chauvet-dj/rogue-r2-wash',
      source: 'ofl',
      manufacturer: 'Chauvet DJ',
      model: 'Rogue R2 Wash',
      categories: ['Moving Head'],
      modes: [{ name: '3-channel', footprint: 3 }],
    },
  ];
  r.library.details['ofl/chauvet-dj/rogue-r2-wash'] = {
    key: 'ofl/chauvet-dj/rogue-r2-wash',
    source: 'ofl',
    profile: libraryProfile,
  };
  r.nextFree = { universe: 1, length: 9, address: 4, suggestion: null };
  return r;
}

function open(r: FakeRig, initial?: Parameters<typeof AddFixturesDialog>[0]['initialChoice']) {
  return renderSignedIn(
    <AddFixturesDialog open onOpenChange={() => undefined} initialChoice={initial} />,
    {
      rig: r,
    },
  );
}

describe('AddFixturesDialog', () => {
  it('asks to pick a fixture type first and keeps Add disabled', async () => {
    open(rig());
    expect(await screen.findByText('Pick a fixture type on the left.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Add \d+ fixtures?$/ })).toBeDisabled();
  });

  it('adds a batch of venue fixtures at the next free address, with a live preview', async () => {
    const user = userEvent.setup();
    const r = rig();
    open(r);
    await user.click(await screen.findByRole('option', { name: /SlimPAR 56/ }));
    const count = await screen.findByLabelText('How many');
    await user.clear(count);
    await user.type(count, '3');
    // Next free after the existing fixture (1-3) is address 4; the preview shows it.
    const preview = await screen.findByRole('region', { name: 'Preview' });
    await waitFor(() => {
      const rows = within(preview).getAllByRole('row').slice(1);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveTextContent('102');
      expect(rows[0]).toHaveTextContent('SlimPAR 102');
      expect(rows[0]).toHaveTextContent('1.004');
      expect(rows[2]).toHaveTextContent('1.010');
    });
    await user.click(screen.getByRole('button', { name: 'Add 3 fixtures' }));
    await waitFor(() => expect(r.callsOf('fixture.add')).toHaveLength(1));
    expect(r.callsOf('fixture.add')[0]?.input).toEqual({
      profileId: venueProfile.id,
      modeId: venueProfile.modes[0]?.id,
      count: 3,
      startNumber: 102,
      name: 'SlimPAR {n}',
      universe: 1,
      startAddress: 4,
      wrapUniverses: false,
      allowOverlap: false,
    });
    expect(r.callsOf('profile.add')).toHaveLength(0);
  });

  it('adds a library fixture by first embedding its profile in the venue', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.on('profile.add', (input) => ({
      profile: { ...(input as object), id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
      created: true,
    }));
    open(r);
    await user.type(await screen.findByLabelText('Search'), 'rogue');
    await user.click(await screen.findByRole('option', { name: /Rogue R2 Wash/ }));
    const select = await screen.findByLabelText('Mode');
    expect(select).toHaveValue('0');
    await user.click(screen.getByLabelText('Patch them now'));
    await user.click(screen.getByRole('button', { name: 'Add 1 fixture' }));
    await waitFor(() => expect(r.callsOf('fixture.add')).toHaveLength(1));
    expect(r.callsOf('profile.add')).toHaveLength(1);
    expect(r.callsOf('profile.add')[0]?.input).toMatchObject({ model: 'Rogue R2 Wash' });
    const added = r.callsOf('fixture.add')[0]?.input;
    expect(added).toMatchObject({ profileId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', count: 1 });
    expect(added).not.toHaveProperty('universe');
  });

  it('refuses a first number that is already taken', async () => {
    const user = userEvent.setup();
    open(rig(), { kind: 'venue', profileId: venueProfile.id });
    const first = await screen.findByLabelText('First fixture number');
    await user.clear(first);
    await user.type(first, '101');
    expect(await screen.findByText(/already in use: 101/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add 1 fixture' })).toBeDisabled();
  });

  it('shows what the server refuses (a stale view) and never offers to double-patch', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.on('fixture.add', () => {
      throw overlapError({ number: 101, name: 'Existing' }, { number: 102, name: 'SlimPAR 102' });
    });
    open(r, { kind: 'venue', profileId: venueProfile.id });
    await user.click(await screen.findByRole('button', { name: 'Add 1 fixture' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('would overlap');
    expect(within(alert).queryByRole('button', { name: 'Double-patch anyway' })).toBeNull();
    expect(r.callsOf('fixture.add')).toHaveLength(1);
  });

  it('turns the start address red and disables Add when it is already taken', async () => {
    const user = userEvent.setup();
    const r = rig();
    open(r, { kind: 'venue', profileId: venueProfile.id });
    const address = await screen.findByLabelText('Start address');
    await waitFor(() => expect(address).toHaveValue(4));
    await user.clear(address);
    await user.type(address, '2');
    await waitFor(() => expect(address).toBeInvalid());
    expect(address).toHaveAccessibleDescription(/overlap 101 Existing/);
    expect(screen.getByRole('button', { name: 'Add 1 fixture' })).toBeDisabled();
    await user.clear(address);
    await user.type(address, '4');
    await waitFor(() => expect(address).not.toBeInvalid());
    expect(screen.getByRole('button', { name: 'Add 1 fixture' })).toBeEnabled();
  });

  it('says so when the library is not installed', async () => {
    const r = rig();
    r.library.available = false;
    r.library.entries = [];
    r.profiles = [];
    open(r);
    expect(await screen.findByText(/not installed on this server/)).toBeInTheDocument();
  });
});
