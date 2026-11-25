import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { patchAddPanel } from '../src/panels/patch-add.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { patchAddStore } from '../src/state/patch-add.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeRig, makeFixture, makeProfile, renderSignedIn } from './rig-helpers.js';

const PatchAdd = patchAddPanel.component;
const panelProps = {} as PanelProps;

const venueProfile = makeProfile();
const libraryProfile = makeProfile({
  manufacturer: 'Chauvet DJ',
  model: 'Rogue R2 Wash',
  shortName: 'R2',
});
const KEY = 'ofl/chauvet-dj/rogue-r2-wash';

function rig() {
  const r = new FakeRig();
  r.profiles = [venueProfile];
  r.fixtures = [
    makeFixture(venueProfile, { number: 101, name: 'Existing', universe: 1, address: 1 }),
  ];
  r.library.entries = [
    {
      key: KEY,
      source: 'ofl',
      manufacturer: 'Chauvet DJ',
      model: 'Rogue R2 Wash',
      categories: ['Moving Head'],
      modes: [{ name: '3-channel', footprint: 3 }],
    },
  ];
  r.library.details[KEY] = { key: KEY, source: 'ofl', profile: libraryProfile };
  r.nextFree = { universe: 1, length: 9, address: 4, suggestion: null };
  return r;
}

const pickVenue = async (user: ReturnType<typeof userEvent.setup>) =>
  user.click(await screen.findByRole('option', { name: /SlimPAR 56/ }));

beforeEach(() => {
  patchAddStore.reset();
  fixtureSelection.clear();
});

describe('Add Fixtures panel', () => {
  it('shows the form to an admin and only a note to everyone else', async () => {
    const { unmount } = renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    expect(await screen.findByTestId('patch-add-form')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeDisabled();
    unmount();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig(), role: 'operator' });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Only an administrator can add fixtures',
    );
    expect(screen.queryByTestId('patch-add-form')).toBeNull();
  });

  it('says it is open while mounted, so the grid knows to prefill it', async () => {
    const { unmount } = renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await screen.findByTestId('patch-add-form');
    expect(patchAddStore.isOpen()).toBe(true);
    unmount();
    expect(patchAddStore.isOpen()).toBe(false);
  });

  it('previews where the fixtures land (next free address, name pattern, start number)', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await pickVenue(user);
    const count = await screen.findByLabelText('How many');
    await user.clear(count);
    await user.type(count, '3');
    const preview = await screen.findByRole('region', { name: 'Preview' });
    await waitFor(() => {
      const rows = within(preview).getAllByRole('row').slice(1);
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveTextContent('102');
      expect(rows[0]).toHaveTextContent('SlimPAR 102');
      expect(rows[0]).toHaveTextContent('1.004–006');
      expect(rows[2]).toHaveTextContent('1.010–012');
    });
    const pattern = screen.getByLabelText('Name');
    await user.clear(pattern);
    await user.type(pattern, 'Wash {{i}');
    const start = screen.getByLabelText('First fixture number');
    await user.clear(start);
    await user.type(start, '200');
    await waitFor(() => {
      const rows = within(preview).getAllByRole('row').slice(1);
      expect(rows[0]).toHaveTextContent('200');
      expect(rows[0]).toHaveTextContent('Wash 1');
      expect(rows[2]).toHaveTextContent('Wash 3');
    });
  });

  it('publishes the addresses it will fill so the grid can outline them', async () => {
    const user = userEvent.setup();
    const { unmount } = renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await pickVenue(user);
    const count = await screen.findByLabelText('How many');
    await user.clear(count);
    await user.type(count, '2');
    await waitFor(() =>
      expect(patchAddStore.getPreview()).toEqual([
        { universe: 1, start: 4, end: 6, label: 'SlimPAR 102' },
        { universe: 1, start: 7, end: 9, label: 'SlimPAR 103' },
      ]),
    );
    // Not patching now: nothing to outline.
    await user.click(screen.getByLabelText('Patch them now'));
    await waitFor(() => expect(patchAddStore.getPreview()).toEqual([]));
    await user.click(screen.getByLabelText('Patch them now'));
    await waitFor(() => expect(patchAddStore.getPreview()).toHaveLength(2));
    unmount();
    expect(patchAddStore.getPreview()).toEqual([]);
  });

  it('leaves a gap between fixtures and sends it with the command', async () => {
    const user = userEvent.setup();
    const r = rig();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: r });
    await pickVenue(user);
    const count = await screen.findByLabelText('How many');
    await user.clear(count);
    await user.type(count, '2');
    await user.clear(screen.getByLabelText('Gap between fixtures'));
    await user.type(screen.getByLabelText('Gap between fixtures'), '2');
    const preview = screen.getByRole('region', { name: 'Preview' });
    await waitFor(() => {
      const rows = within(preview).getAllByRole('row').slice(1);
      expect(rows[0]).toHaveTextContent('1.004–006');
      expect(rows[1]).toHaveTextContent('1.009–011');
    });
    r.on('fixture.add', () => ({ fixtures: [] }));
    await user.click(screen.getByRole('button', { name: 'Add to patch' }));
    await waitFor(() => expect(r.callsOf('fixture.add')).toHaveLength(1));
    expect(r.callsOf('fixture.add')[0]?.input).toMatchObject({
      count: 2,
      universe: 1,
      startAddress: 4,
      addressGap: 2,
    });
  });

  it('refuses a start address that is taken: red field, the reason, and Add is off', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await pickVenue(user);
    const address = await screen.findByLabelText('Start address');
    expect(address).not.toBeInvalid();
    await user.clear(address);
    await user.type(address, '2');
    await waitFor(() => expect(address).toBeInvalid());
    // The reason is tied to the field, shown under it and as its tooltip.
    expect(address).toHaveAccessibleDescription(
      'Addresses 1.002–1.004 overlap 101 Existing (1.001–1.003).',
    );
    expect(address).toHaveAttribute(
      'title',
      'Addresses 1.002–1.004 overlap 101 Existing (1.001–1.003).',
    );
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeDisabled();
    const preview = screen.getByRole('region', { name: 'Preview' });
    expect(within(preview).getAllByRole('row')[1]).toHaveTextContent('(overlap)');
    // The grid is told the same addresses; nothing moved the number the user typed.
    expect(address).toHaveValue(2);
    expect(patchAddStore.getPreview()).toEqual([
      { universe: 1, start: 2, end: 4, label: 'SlimPAR 102' },
    ]);
    // Typing an address turns the automatic next free address off, and "next free" is explicit.
    expect(screen.getByLabelText('Use the next free address')).not.toBeChecked();
    await user.click(screen.getByLabelText('Use the next free address'));
    await waitFor(() => expect(address).not.toBeInvalid());
    expect(address).toHaveValue(4);
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeEnabled();
  });

  it('checks every fixture of the batch, not only the first one', async () => {
    const user = userEvent.setup();
    const r = rig();
    // Existing fixture at 1-3 plus another at 10-12: three new ones from 4 hit the second.
    r.fixtures.push(
      makeFixture(venueProfile, { number: 102, name: 'Second', universe: 1, address: 10 }),
    );
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: r });
    await pickVenue(user);
    const address = await screen.findByLabelText('Start address');
    await user.clear(address);
    await user.type(address, '4');
    expect(address).not.toBeInvalid();
    const count = screen.getByLabelText('How many');
    await user.clear(count);
    await user.type(count, '3');
    // 4-6, 7-9, 10-12: the third one runs into Second.
    await waitFor(() => expect(address).toBeInvalid());
    expect(address).toHaveAccessibleDescription(/Addresses 1\.010–1\.012 overlap 102 Second/);
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeDisabled();
    // A gap moves the fixtures along; with a gap of 5 the middle one is the one in the way.
    await user.clear(count);
    await user.type(count, '2');
    await waitFor(() => expect(address).not.toBeInvalid());
    await user.clear(screen.getByLabelText('Gap between fixtures'));
    await user.type(screen.getByLabelText('Gap between fixtures'), '3');
    await waitFor(() => expect(address).toBeInvalid());
    expect(address).toHaveAccessibleDescription(/overlap 102 Second \(1\.010–1\.012\)/);
  });

  it('refuses a batch that runs past address 512 and says how much is left', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await pickVenue(user);
    const count = await screen.findByLabelText('How many');
    await user.clear(count);
    await user.type(count, '4');
    const address = screen.getByLabelText('Start address');
    await user.clear(address);
    await user.type(address, '505');
    // 4 x 3 = 12 channels from 505: only 8 left.
    await waitFor(() => expect(address).toBeInvalid());
    expect(address).toHaveAccessibleDescription(
      'Needs 12 channels from 505; only 8 left in universe 1.',
    );
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeDisabled();
    // The grid outlines the part of it that is left, as a conflict.
    expect(patchAddStore.getPreview()).toEqual([{ universe: 1, start: 505, end: 512, bad: true }]);
    // Continuing in the next universe is an explicit choice.
    await user.click(screen.getByLabelText('Continue in the next universe when this one is full'));
    await waitFor(() => expect(address).not.toBeInvalid());
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeEnabled();
  });

  it('keeps the address the user chose when the mode changes', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await pickVenue(user);
    const address = await screen.findByLabelText('Start address');
    await user.clear(address);
    await user.type(address, '20');
    const mode = screen.getByLabelText('Mode') as HTMLSelectElement;
    expect(mode.options.length).toBeGreaterThan(1);
    await user.selectOptions(mode, mode.options[mode.options.length - 1]?.value ?? '0');
    await screen.findByLabelText('Mode');
    expect(screen.getByLabelText('Start address')).toHaveValue(20);
  });

  it('loads the type and mode chosen in the Library ("Use in patch")', async () => {
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await screen.findByTestId('patch-add-form');
    expect(screen.getByText(/Pick a fixture type from the list above/)).toBeInTheDocument();
    act(() => patchAddStore.useProfile({ kind: 'library', key: KEY }, 1));
    expect(await screen.findByText('Chauvet DJ Rogue R2 Wash')).toBeInTheDocument();
    expect(screen.getByLabelText('Mode')).toHaveValue('1');
    expect(screen.getByLabelText('Name')).toHaveValue('R2 {n}');
  });

  it('takes the universe and address of a cell clicked on the grid', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await pickVenue(user);
    await screen.findByLabelText('Start address');
    act(() => patchAddStore.prefillAddress(3, 77));
    await waitFor(() => expect(screen.getByLabelText('Start address')).toHaveValue(77));
    expect(screen.getByLabelText('Universe')).toHaveValue(3);
    // It stays where the user put it, instead of jumping to the next free address.
    expect(screen.getByLabelText('Use the next free address')).not.toBeChecked();
    const preview = screen.getByRole('region', { name: 'Preview' });
    expect(within(preview).getAllByRole('row')[1]).toHaveTextContent('3.077');
  });

  it('adds the fixtures, selects them and stays ready for the next batch', async () => {
    const user = userEvent.setup();
    const r = rig();
    const added = makeFixture(venueProfile, {
      number: 102,
      name: 'SlimPAR 102',
      universe: 1,
      address: 4,
    });
    r.on('fixture.add', () => ({ fixtures: [added] }));
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: r });
    await pickVenue(user);
    await user.click(await screen.findByRole('button', { name: 'Add to patch' }));
    await waitFor(() => expect(r.callsOf('fixture.add')).toHaveLength(1));
    expect(r.callsOf('fixture.add')[0]?.input).toEqual({
      profileId: venueProfile.id,
      modeId: venueProfile.modes[0]?.id,
      count: 1,
      startNumber: 102,
      name: 'SlimPAR {n}',
      universe: 1,
      startAddress: 4,
      wrapUniverses: false,
      allowOverlap: false,
    });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([added.id]));
    // Still showing the form with the type chosen.
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeInTheDocument();
    expect(screen.getByLabelText('Mode')).toBeInTheDocument();
  });

  it('refuses a first number that is already taken', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchAdd {...panelProps} />, { rig: rig() });
    await pickVenue(user);
    const first = await screen.findByLabelText('First fixture number');
    await user.clear(first);
    await user.type(first, '101');
    expect(await screen.findByText(/already in use: 101/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add to patch' })).toBeDisabled();
  });
});
