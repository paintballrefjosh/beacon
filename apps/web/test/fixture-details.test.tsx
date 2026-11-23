import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { fixtureDetailsPanel } from '../src/panels/fixture-details.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeRig, makeFixture, makeProfile, renderSignedIn } from './rig-helpers.js';

const FixtureDetails = fixtureDetailsPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile(); // 3-channel and 7-channel modes
const other = makeProfile({ manufacturer: 'Acme', model: 'Spot', shortName: 'Spot' });
const front1 = makeFixture(profile, { number: 101, name: 'Front 1', universe: 1, address: 1 });
const front2 = makeFixture(profile, { number: 102, name: 'Front 2', universe: 2, address: 10 });
const spot = makeFixture(other, { number: 300, name: 'Spot A' });
spot.tags = ['stage'];
const wide = makeFixture(profile, {
  number: 103,
  name: 'Wide',
  universe: 1,
  address: 100,
  modeIndex: 1,
});
wide.position = { x: 1.5, y: 2, z: 6 };
wide.rotation = { x: 0, y: 0, z: 90 };

function rig(...fixtures: (typeof front1)[]) {
  const r = new FakeRig();
  r.profiles = [profile, other];
  r.fixtures = fixtures;
  return r;
}

const select = (...fixtures: (typeof front1)[]) =>
  act(() => fixtureSelection.set(fixtures.map((f) => f.id)));

beforeEach(() => fixtureSelection.clear());

describe('Fixture Details', () => {
  it('shows an empty state when nothing is selected', async () => {
    renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(front1) });
    expect(await screen.findByTestId('fixture-details-empty')).toHaveTextContent(
      'Select a fixture in the Patch panel',
    );
  });

  it('follows the shared selection and shows the fixture', async () => {
    renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(front1, front2) });
    await screen.findByTestId('fixture-details-empty');
    select(front2);
    const details = await screen.findByTestId('fixture-details');
    expect(within(details).getByRole('heading', { level: 2 })).toHaveTextContent('102 Front 2');
    expect(screen.getByTestId('fixture-profile')).toHaveTextContent('Chauvet SlimPAR 56');
    expect(screen.getByLabelText('Mode')).toHaveDisplayValue('3-channel (3 channels)');
    expect(screen.getByLabelText('Address')).toHaveValue('2.010');
    expect(screen.getByTestId('fixture-range')).toHaveTextContent('2.010–2.012');
    select(front1);
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('101 Front 1'),
    );
  });

  it('lists the channels with offset, absolute address, attribute and category', async () => {
    renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(wide) });
    select(wide);
    const table = await screen.findByTestId('fixture-channels');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(7);
    // Fixture at 1.100 in the 7-channel mode: Dimmer is channel 1 at 1.100.
    expect(rows[0]).toHaveTextContent('1');
    expect(rows[0]).toHaveTextContent('1.100');
    expect(rows[0]).toHaveTextContent('Dimmer');
    expect(rows[0]).toHaveTextContent('Intensity');
    expect(rows[1]).toHaveTextContent('1.101');
    expect(rows[1]).toHaveTextContent('ColorAdd_R');
    expect(rows[1]).toHaveTextContent('Color');
    expect(rows[4]).toHaveTextContent('Shutter1Strobe');
    expect(rows[4]).toHaveTextContent('Beam');
    expect(rows[6]).toHaveTextContent('1.106');
    expect(rows[6]).toHaveTextContent('Control');
    expect(screen.getByTestId('fixture-range')).toHaveTextContent('1.100–1.106');
  });

  it('shows position and rotation when the fixture is placed, a note when it is not', async () => {
    renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(wide, front1) });
    select(wide);
    expect(await screen.findByTestId('fixture-position')).toHaveTextContent('1.5, 2, 6');
    expect(screen.getByTestId('fixture-position')).toHaveTextContent('0, 0, 90');
    select(front1);
    expect(await screen.findByText(/Not placed on the 2D plan/)).toBeInTheDocument();
    expect(screen.queryByTestId('fixture-position')).toBeNull();
  });

  it('shows an unpatched fixture and its tags', async () => {
    renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(spot) });
    select(spot);
    expect(await screen.findByTestId('fixture-range')).toHaveTextContent('Unpatched');
    expect(screen.getByLabelText('Address')).toHaveValue('');
    expect(screen.getByLabelText('Tags')).toHaveValue('stage');
  });

  it('shows RDM details when a discovered device is matched to the fixture', async () => {
    const r = rig(front1);
    r.rdm.lines = [{ id: 'line1', name: 'Port 1', kind: 'simulated', status: 'idle' }];
    r.rdm.devices['line1'] = [
      {
        uid: '7FF0:00000001',
        manufacturerId: 0x7ff0,
        modelId: 1,
        manufacturer: 'Chauvet',
        model: 'SlimPAR',
        startAddress: 1,
        footprint: 3,
        personality: { current: 2, count: 4 },
        lampHours: 12,
        fixtureId: front1.id,
      },
    ];
    renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
    select(front1);
    const rdm = await screen.findByTestId('fixture-rdm');
    expect(rdm).toHaveTextContent('7FF0:00000001');
    expect(rdm).toHaveTextContent('Chauvet SlimPAR');
    expect(rdm).toHaveTextContent('2 of 4');
    expect(rdm).toHaveTextContent('12');
  });

  describe('as an admin', () => {
    it('renames the fixture inline', async () => {
      const user = userEvent.setup();
      const r = rig(front1);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const name = await screen.findByLabelText('Name');
      await user.clear(name);
      await user.type(name, 'Stage Left{Enter}');
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      expect(r.callsOf('fixture.update')[0]?.input).toEqual({
        updates: [{ id: front1.id, name: 'Stage Left' }],
      });
    });

    it('renumbers, with an inline error for a bad number', async () => {
      const user = userEvent.setup();
      const r = rig(front1);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const number = await screen.findByLabelText('Number');
      await user.clear(number);
      await user.type(number, 'abc{Enter}');
      expect(await screen.findByRole('alert')).toHaveTextContent(/whole number/i);
      expect(r.callsOf('fixture.update')).toHaveLength(0);
      await user.clear(number);
      await user.type(number, '150{Enter}');
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      expect(r.callsOf('fixture.update')[0]?.input).toEqual({
        updates: [{ id: front1.id, number: 150 }],
      });
    });

    it('re-addresses with a universe.address value, and unpatches when it is cleared', async () => {
      const user = userEvent.setup();
      const r = rig(front1);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const address = await screen.findByLabelText('Address');
      await user.clear(address);
      await user.type(address, '3.045{Enter}');
      await waitFor(() => expect(r.callsOf('fixture.patch')).toHaveLength(1));
      expect(r.callsOf('fixture.patch')[0]?.input).toEqual({
        assignments: [{ id: front1.id, universe: 3, address: 45 }],
        allowOverlap: false,
      });
      await user.clear(address);
      await user.keyboard('{Enter}');
      await waitFor(() => expect(r.callsOf('fixture.unpatch')).toHaveLength(1));
    });

    it('changes the mode and the tags', async () => {
      const user = userEvent.setup();
      const r = rig(front1);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      await user.selectOptions(await screen.findByLabelText('Mode'), profile.modes[1]!.id);
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      expect(r.callsOf('fixture.update')[0]?.input).toEqual({
        updates: [{ id: front1.id, modeId: profile.modes[1]!.id }],
      });
      const tags = screen.getByLabelText('Tags');
      await user.type(tags, 'front, wash{Enter}');
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(2));
      expect(r.callsOf('fixture.update')[1]?.input).toEqual({
        updates: [{ id: front1.id, tags: ['front', 'wash'] }],
      });
    });

    it('opens the full edit dialog', async () => {
      const user = userEvent.setup();
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(front1) });
      select(front1);
      await user.click(await screen.findByTestId('fixture-details-edit'));
      expect(
        await screen.findByRole('dialog', { name: 'Edit fixture 101 Front 1' }),
      ).toBeInTheDocument();
    });
  });

  describe('with several fixtures selected', () => {
    it('summarises them and applies bulk fields to all', async () => {
      const user = userEvent.setup();
      const r = rig(front1, front2, spot);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1, front2);
      const multi = await screen.findByTestId('fixture-details-multi');
      expect(within(multi).getByRole('heading', { level: 2 })).toHaveTextContent(
        '2 fixtures selected',
      );
      expect(multi).toHaveTextContent('Chauvet SlimPAR 56 × 2');
      expect(multi).toHaveTextContent('1, 2');
      expect(multi).toHaveTextContent('6 channels');
      // Same type: the mode can be changed for all.
      expect(screen.getByLabelText('Mode')).toBeInTheDocument();
      await user.type(screen.getByLabelText('Tags'), 'house{Enter}');
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      expect(r.callsOf('fixture.update')[0]?.input).toEqual({
        updates: [
          { id: front1.id, tags: ['house'] },
          { id: front2.id, tags: ['house'] },
        ],
      });
    });

    it('offers the mode only when every fixture is the same type, and clears the selection', async () => {
      const user = userEvent.setup();
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(front1, spot) });
      select(front1, spot);
      const multi = await screen.findByTestId('fixture-details-multi');
      expect(within(multi).queryByLabelText('Mode')).toBeNull();
      expect(multi).toHaveTextContent('1 not patched');
      await user.click(within(multi).getByRole('button', { name: 'Clear selection' }));
      expect(await screen.findByTestId('fixture-details-empty')).toBeInTheDocument();
      expect(fixtureSelection.get()).toEqual([]);
    });
  });

  describe('as a viewer', () => {
    it('shows everything but cannot edit', async () => {
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(front1), role: 'operator' });
      select(front1);
      expect(await screen.findByLabelText('Name')).toBeDisabled();
      expect(screen.getByLabelText('Number')).toBeDisabled();
      expect(screen.getByLabelText('Address')).toBeDisabled();
      expect(screen.getByLabelText('Mode')).toBeDisabled();
      expect(screen.getByLabelText('Tags')).toBeDisabled();
      expect(screen.queryByTestId('fixture-details-edit')).toBeNull();
      expect(screen.getByText('Read only')).toBeInTheDocument();
      expect(screen.getByTestId('fixture-channels')).toBeInTheDocument();
    });
  });
});
