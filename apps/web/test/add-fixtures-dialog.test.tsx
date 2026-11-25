import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { AddFixturesDialog, AddFixturesHost } from '../src/panels/add-fixtures-dialog.js';
import { addFixturesPopup, openAddFixtures } from '../src/state/add-fixtures-popup.js';
import { patchAddStore } from '../src/state/patch-add.js';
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

beforeEach(() => {
  addFixturesPopup.reset();
  patchAddStore.reset();
});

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
    // Wait for the next free address (4), so the form is valid and Add is enabled.
    await waitFor(() => expect(screen.getByLabelText('Start address')).toHaveValue(4));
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

describe('the Add fixtures popup (opened from the Library, the grid and the buttons)', () => {
  it('is a non-modal side sheet: no overlay, the page behind stays usable', async () => {
    renderSignedIn(<AddFixturesHost />, { rig: rig() });
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => void openAddFixtures());
    const popup = await screen.findByRole('dialog', { name: 'Add fixtures' });
    expect(popup).toHaveAttribute('aria-modal', 'false');
    expect(popup).toHaveAttribute('data-testid', 'add-fixtures-popup');
  });

  it('opens prefilled with the universe and address of a free cell, and keeps them', async () => {
    const r = rig();
    renderSignedIn(<AddFixturesHost />, { rig: r });
    act(
      () =>
        void openAddFixtures({
          choice: { kind: 'venue', profileId: venueProfile.id },
          universe: 2,
          address: 77,
        }),
    );
    const popup = await screen.findByRole('dialog', { name: 'Add fixtures' });
    const address = await within(popup).findByLabelText('Start address');
    expect(address).toHaveValue(77);
    expect(within(popup).getByLabelText('Universe')).toHaveValue(2);
    // The auto "next free" did not move it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(address).toHaveValue(77);
  });

  it('opens with the fixture type and mode it was asked for', async () => {
    renderSignedIn(<AddFixturesHost />, { rig: rig() });
    act(
      () =>
        void openAddFixtures({
          choice: { kind: 'venue', profileId: venueProfile.id },
          modeIndex: 1,
        }),
    );
    const popup = await screen.findByRole('dialog', { name: 'Add fixtures' });
    expect(await within(popup).findByLabelText('Mode')).toHaveValue('1');
    expect(within(popup).getAllByText(/SlimPAR 56/).length).toBeGreaterThan(0);
  });

  it('shows the pending names on the grid and the red conflict while it is open', async () => {
    const user = userEvent.setup();
    renderSignedIn(<AddFixturesHost />, { rig: rig() });
    act(
      () =>
        void openAddFixtures({
          choice: { kind: 'venue', profileId: venueProfile.id },
          universe: 1,
          address: 2,
        }),
    );
    const popup = await screen.findByRole('dialog', { name: 'Add fixtures' });
    // 3 channels at 1.002 run into the existing fixture at 1-3.
    const address = await within(popup).findByLabelText('Start address');
    await waitFor(() => expect(address).toHaveAttribute('aria-invalid', 'true'));
    expect(patchAddStore.getPreview()[0]).toMatchObject({ universe: 1, start: 2 });
    expect(within(popup).getByRole('button', { name: /^Add \d+ fixtures?$/ })).toBeDisabled();
    await user.clear(address);
    await user.type(address, '10');
    await waitFor(() => expect(address).not.toHaveAttribute('aria-invalid'));
    expect(patchAddStore.getPreview()[0]).toMatchObject({ universe: 1, start: 10 });
    expect(patchAddStore.getPreview()[0]?.bad).toBeFalsy();
  });

  it('follows a second request while it is open, closes on Escape and clears the grid outline', async () => {
    const user = userEvent.setup();
    renderSignedIn(<AddFixturesHost />, { rig: rig() });
    act(() => void openAddFixtures({ choice: { kind: 'venue', profileId: venueProfile.id } }));
    const popup = await screen.findByRole('dialog', { name: 'Add fixtures' });
    await within(popup).findByLabelText('Start address');
    // A click on a free cell of the grid while it is open sets the address.
    act(() => void openAddFixtures({ universe: 1, address: 200 }));
    await waitFor(() => expect(within(popup).getByLabelText('Start address')).toHaveValue(200));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    // Esc closes it when the focus is in it.
    within(popup).getByLabelText('How many').focus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patchAddStore.getPreview()).toEqual([]);
    expect(patchAddStore.isOpen()).toBe(false);
  });

  it('is drawn once even when several panels host it', async () => {
    renderSignedIn(
      <>
        <AddFixturesHost />
        <AddFixturesHost />
      </>,
      { rig: rig() },
    );
    act(() => void openAddFixtures());
    await screen.findByRole('dialog', { name: 'Add fixtures' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('hands the request to the Add Fixtures panel instead, when that panel is open', () => {
    renderSignedIn(<AddFixturesHost />, { rig: rig() });
    const release = patchAddStore.registerOpen('panel');
    const where = openAddFixtures({ universe: 1, address: 40 });
    expect(where).toBe('panel');
    expect(patchAddStore.get()).toMatchObject({ universe: 1, address: 40 });
    expect(screen.queryByRole('dialog')).toBeNull();
    release();
  });
});
