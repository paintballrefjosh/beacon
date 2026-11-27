import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { fixtureDetailsPanel } from '../src/panels/fixture-details.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { fixtureSelection } from '../src/state/selection.js';
import { unsavedGuards } from '../src/state/unsaved-guard.js';
import { FakeRig, makeFixture, makeProfile, overlapError, renderSignedIn } from './rig-helpers.js';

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
    it('stages edits and applies them with Save as ONE fixture.update', async () => {
      const user = userEvent.setup();
      const r = rig(front1);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const save = await screen.findByTestId('fixture-details-save');
      // Nothing to save yet, and no "Edit" button: the fields are the editor.
      expect(save).toBeDisabled();
      expect(screen.queryByTestId('fixture-details-edit')).toBeNull();
      expect(screen.queryByText('Unsaved changes')).toBeNull();

      const name = screen.getByLabelText('Name');
      await user.clear(name);
      await user.type(name, 'Stage Left');
      await user.clear(screen.getByLabelText('Number'));
      await user.type(screen.getByLabelText('Number'), '150');
      await user.selectOptions(screen.getByLabelText('Mode'), profile.modes[1]!.id);
      await user.type(screen.getByLabelText('Tags'), 'front, wash');
      await user.clear(screen.getByLabelText('Address'));
      await user.type(screen.getByLabelText('Address'), '3.045');
      // Still nothing sent; the panel says so.
      expect(r.calls).toHaveLength(0);
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
      expect(screen.getByTestId('fixture-range')).toHaveTextContent('3.045–3.051');
      expect(save).toBeEnabled();

      await user.click(save);
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      // One command carries every change: this is the single undo step.
      expect(r.calls).toHaveLength(1);
      expect(r.callsOf('fixture.update')[0]?.input).toEqual({
        updates: [
          {
            id: front1.id,
            name: 'Stage Left',
            number: 150,
            modeId: profile.modes[1]!.id,
            tags: ['front', 'wash'],
            patch: { universe: 3, address: 45 },
          },
        ],
      });
      await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull());
    });

    it('unpatches when the address is cleared, and Revert puts the saved values back', async () => {
      const user = userEvent.setup();
      const r = rig(front1);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const address = await screen.findByLabelText('Address');
      await user.clear(address);
      expect(screen.getByTestId('fixture-range')).toHaveTextContent('Unpatched');
      await user.click(screen.getByRole('button', { name: 'Revert' }));
      expect(screen.getByLabelText('Address')).toHaveValue('1.001');
      expect(screen.queryByText('Unsaved changes')).toBeNull();
      await user.clear(screen.getByLabelText('Address'));
      await user.click(screen.getByTestId('fixture-details-save'));
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      expect(r.callsOf('fixture.update')[0]?.input).toEqual({
        updates: [{ id: front1.id, patch: null }],
      });
    });

    it('shows a taken number and an address in use inline, and will not save them', async () => {
      const user = userEvent.setup();
      const r = rig(front1, front2);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const number = await screen.findByLabelText('Number');
      await user.clear(number);
      await user.type(number, '102');
      expect(number).toHaveAttribute('aria-invalid', 'true');
      expect(await screen.findByRole('alert')).toHaveTextContent(/already used/i);
      expect(screen.getByTestId('fixture-details-save')).toBeDisabled();
      await user.clear(number);
      await user.type(number, '101');
      await waitFor(() => expect(number).not.toHaveAttribute('aria-invalid'));

      // front2 is at 2.010-2.012; 2.011 would sit on top of it.
      const address = screen.getByLabelText('Address');
      await user.clear(address);
      await user.type(address, '2.011');
      expect(address).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent('Overlaps with 102 Front 2');
      expect(screen.getByTestId('fixture-details-save')).toBeDisabled();
      await user.clear(address);
      await user.type(address, '2.510');
      await waitFor(() => expect(screen.getByTestId('fixture-details-save')).toBeEnabled());
      expect(r.calls).toHaveLength(0);
    });

    it('shows the server refusal on the field and stays unsaved', async () => {
      const user = userEvent.setup();
      const r = rig(front1, front2);
      r.on('fixture.update', () => {
        throw overlapError(front1, front2);
      });
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const address = await screen.findByLabelText('Address');
      await user.clear(address);
      await user.type(address, '5.001');
      await user.click(screen.getByTestId('fixture-details-save'));
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      expect(await screen.findByRole('alert')).toHaveTextContent(/overlap/i);
      expect(address).toHaveAttribute('aria-invalid', 'true');
      // Still staged: the user can fix it and try again.
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
      expect(address).toHaveValue('5.001');
    });

    it('deletes from the bottom bar, after a confirmation', async () => {
      const user = userEvent.setup();
      const r = rig(front1, front2);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1);
      const del = await screen.findByTestId('fixture-details-delete');
      // In the footer with Revert and Save (on the left of them), not in the header.
      const footer = screen.getByTestId('fixture-details-footer');
      expect(footer).toContainElement(del);
      expect(screen.getByRole('heading', { level: 2 }).closest('header')).not.toContainElement(del);
      expect(del).toHaveClass(/danger/);
      const order = [...footer.querySelectorAll('button')].map((b) => b.textContent);
      expect(order).toEqual(['Delete', 'Revert', 'Save']);
      await user.click(del);
      const dialog = await screen.findByRole('dialog');
      expect(r.callsOf('fixture.delete')).toHaveLength(0);
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(r.callsOf('fixture.delete')).toHaveLength(1));
      expect(r.callsOf('fixture.delete')[0]?.input).toEqual({ ids: [front1.id] });
      expect(fixtureSelection.get()).toEqual([]);
    });

    describe('leaving with unsaved changes', () => {
      async function dirtyFront1() {
        const user = userEvent.setup();
        const r = rig(front1, front2);
        renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
        select(front1);
        const name = await screen.findByLabelText('Name');
        await user.clear(name);
        await user.type(name, 'Renamed');
        return { user, r };
      }

      it('asks when another fixture is selected; Cancel keeps the fixture and the selection', async () => {
        const { user, r } = await dirtyFront1();
        select(front2);
        const dialog = await screen.findByRole('dialog', { name: 'Unsaved changes' });
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        // The shared selection goes back, so every panel agrees on what is being edited.
        await waitFor(() => expect(fixtureSelection.get()).toEqual([front1.id]));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getByLabelText('Name')).toHaveValue('Renamed');
        expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('101 Front 1');
        expect(r.calls).toHaveLength(0);
      });

      it('Discard drops the edits and shows the new selection', async () => {
        const { user, r } = await dirtyFront1();
        select(front2);
        const dialog = await screen.findByRole('dialog', { name: 'Unsaved changes' });
        await user.click(within(dialog).getByRole('button', { name: 'Discard' }));
        await waitFor(() =>
          expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('102 Front 2'),
        );
        expect(screen.getByLabelText('Name')).toHaveValue('Front 2');
        expect(fixtureSelection.get()).toEqual([front2.id]);
        expect(r.calls).toHaveLength(0);
      });

      it('Apply saves one update, then shows the new selection', async () => {
        const { user, r } = await dirtyFront1();
        select(front2);
        const dialog = await screen.findByRole('dialog', { name: 'Unsaved changes' });
        await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
        await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
        expect(r.callsOf('fixture.update')[0]?.input).toEqual({
          updates: [{ id: front1.id, name: 'Renamed' }],
        });
        await waitFor(() =>
          expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('102 Front 2'),
        );
        expect(fixtureSelection.get()).toEqual([front2.id]);
      });

      it('Apply that is refused stays on the fixture, with the error showing', async () => {
        const { user, r } = await dirtyFront1();
        r.on('fixture.update', () => {
          throw overlapError(front1, front2);
        });
        select(front2);
        const dialog = await screen.findByRole('dialog', { name: 'Unsaved changes' });
        await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
        await waitFor(() => expect(fixtureSelection.get()).toEqual([front1.id]));
        expect(screen.getByLabelText('Name')).toHaveValue('Renamed');
        expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
      });

      it('also asks for a multi-selection, and when the page or the panel is left', async () => {
        const { user } = await dirtyFront1();
        select(front1, front2);
        const dialog = await screen.findByRole('dialog', { name: 'Unsaved changes' });
        await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(fixtureSelection.get()).toEqual([front1.id]));

        // Switching page or closing the panel goes through the same guard.
        expect(unsavedGuards.anyDirty()).toBe(true);
        const leaving = unsavedGuards.confirmLeave();
        const prompt = await screen.findByRole('dialog', { name: 'Unsaved changes' });
        await user.click(within(prompt).getByRole('button', { name: 'Cancel' }));
        expect(await leaving).toBe(false);
        const again = unsavedGuards.confirmLeave();
        const second = await screen.findByRole('dialog', { name: 'Unsaved changes' });
        await user.click(within(second).getByRole('button', { name: 'Discard' }));
        expect(await again).toBe(true);
        expect(unsavedGuards.anyDirty()).toBe(false);
      });

      it('does not ask when nothing was changed', async () => {
        const user = userEvent.setup();
        renderSignedIn(<FixtureDetails {...panelProps} />, { rig: rig(front1, front2) });
        select(front1);
        await user.type(await screen.findByLabelText('Name'), 'x{Backspace}');
        select(front2);
        await waitFor(() =>
          expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('102 Front 2'),
        );
        expect(screen.queryByRole('dialog')).toBeNull();
      });
    });
  });

  describe('with several fixtures selected', () => {
    it('summarises them and stages bulk fields, saved together as one update', async () => {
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
      await user.selectOptions(screen.getByLabelText('Mode'), profile.modes[1]!.id);
      await user.type(screen.getByLabelText('Tags'), 'house');
      expect(r.calls).toHaveLength(0);
      expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
      await user.click(screen.getByTestId('fixture-details-save'));
      await waitFor(() => expect(r.callsOf('fixture.update')).toHaveLength(1));
      expect(r.calls).toHaveLength(1);
      expect(r.callsOf('fixture.update')[0]?.input).toEqual({
        updates: [
          { id: front1.id, modeId: profile.modes[1]!.id, tags: ['house'] },
          { id: front2.id, modeId: profile.modes[1]!.id, tags: ['house'] },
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

    it('deletes all of them after a confirmation', async () => {
      const user = userEvent.setup();
      const r = rig(front1, front2);
      renderSignedIn(<FixtureDetails {...panelProps} />, { rig: r });
      select(front1, front2);
      await user.click(await screen.findByTestId('fixture-details-delete'));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
      await waitFor(() => expect(r.callsOf('fixture.delete')).toHaveLength(1));
      expect(r.callsOf('fixture.delete')[0]?.input).toEqual({ ids: [front1.id, front2.id] });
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
      // The same layout, without Delete, Save, Revert or an Unsaved marker.
      expect(screen.queryByTestId('fixture-details-delete')).toBeNull();
      expect(screen.queryByTestId('fixture-details-save')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Revert' })).toBeNull();
      expect(screen.getByText('Read only')).toBeInTheDocument();
      expect(screen.getByTestId('fixture-channels')).toBeInTheDocument();
    });
  });
});
