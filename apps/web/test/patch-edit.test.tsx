import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { patchPanel } from '../src/panels/patch.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeRig, makeFixture, makeProfile, overlapError, renderSignedIn } from './rig-helpers.js';

const PatchPanel = patchPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile(); // modes: 3-channel, 7-channel
const front1 = makeFixture(profile, { number: 101, name: 'Front 1', universe: 1, address: 1 });
const front2 = makeFixture(profile, { number: 102, name: 'Front 2', universe: 1, address: 4 });
const spare = makeFixture(profile, { number: 200, name: 'Spare' });

function rigWith(...fixtures: (typeof front1)[]) {
  const rig = new FakeRig();
  rig.profiles = [profile];
  rig.fixtures = fixtures;
  return rig;
}

const rowOf = (name: string) => screen.getByText(name).closest('[role="row"]') as HTMLElement;

beforeEach(() => {
  fixtureSelection.clear();
  try {
    // These tests drive the spreadsheet; the grid is the default view.
    localStorage.setItem('beacon.patch.view', 'list');
  } catch {
    // no storage: the view starts as the grid
  }
});

describe('Patch: finding out how to edit', () => {
  it('tells an admin that cells can be double-clicked and puts a tooltip on them', async () => {
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rigWith(front1) });
    await screen.findByText('Front 1');
    expect(screen.getByText(/Double-click a No\., Name or Address cell/)).toBeInTheDocument();
    const cells = within(rowOf('Front 1')).getAllByRole('gridcell');
    for (const index of [0, 1, 3])
      expect(cells[index]).toHaveAttribute('title', 'Double-click to edit');
    // The ones that cannot be typed into carry no such promise.
    expect(cells[4]).not.toHaveAttribute('title', 'Double-click to edit');
    expect(cells[1]).not.toHaveAttribute('aria-readonly');
  });

  it('makes the patch read-only for everyone else, with the reason in a tooltip', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rigWith(front1), role: 'operator' });
    await screen.findByText('Front 1');
    const cells = within(rowOf('Front 1')).getAllByRole('gridcell');
    for (const index of [0, 1, 3]) {
      expect(cells[index]).toHaveAttribute('title', 'Only an administrator can edit the patch');
      expect(cells[index]).toHaveAttribute('aria-readonly', 'true');
    }
    expect(
      screen.getByText(/Read only: only an administrator can edit the patch/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Edit/ })).toBeNull();
    await user.dblClick(screen.getByText('Front 1'));
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('does nothing when a cell that cannot be edited is double-clicked', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rigWith(front1) });
    await screen.findByText('Front 1');
    const cells = within(rowOf('Front 1')).getAllByRole('gridcell');
    await user.dblClick(cells[4]!); // channels
    await user.dblClick(cells[5]!); // ends at
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens an inline editor that has a real height (the "yellow pill")', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rigWith(front1) });
    await user.dblClick(await screen.findByText('Front 1'));
    const input = screen.getByRole('textbox', { name: /Edit Name of Front 1/ });
    expect(input).toHaveValue('Front 1');
    expect(input).toHaveFocus();
    // The cell it sits in is a stretched grid cell, not shrink-wrapped to its text. (jsdom has no
    // layout: the e2e test measures the real height. This guards the markup.)
    expect(input.closest('[role="gridcell"]')).toHaveAttribute('data-editing', 'true');
  });
});

describe('Patch: the Edit button and dialog', () => {
  it('has an Edit button on every row for an admin, which selects the row and opens the dialog', async () => {
    const user = userEvent.setup();
    const rig = rigWith(front1, front2);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    await user.click(screen.getByRole('button', { name: 'Edit fixture 102 Front 2' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit fixture 102 Front 2' });
    expect(fixtureSelection.get()).toEqual([front2.id]);
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Front 2');
    expect(within(dialog).getByLabelText('No.')).toHaveValue(102);
    expect(within(dialog).getByLabelText('Universe')).toHaveValue(1);
    expect(within(dialog).getByLabelText('Start address')).toHaveValue(4);
    expect(within(dialog).getByLabelText('Mode')).toHaveValue(front2.modeId);
    // The mode list shows each mode's channel count.
    expect(
      within(dialog).getByRole('option', { name: '7-channel (7 channels)' }),
    ).toBeInTheDocument();
  });

  it('has an Edit button in the toolbar that needs exactly one selected fixture', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rigWith(front1, front2) });
    await screen.findByText('Front 1');
    const edit = screen.getByTestId('patch-edit');
    expect(edit).toBeDisabled();
    expect(edit).toHaveAttribute('title', 'Select one fixture to edit it');
    await user.click(screen.getByText('Front 1'));
    expect(edit).toBeEnabled();
    await user.keyboard('{Control>}');
    await user.click(screen.getByText('Front 2'));
    await user.keyboard('{/Control}');
    expect(edit).toBeDisabled();
    await user.click(screen.getByText('Front 1'));
    await user.click(edit);
    expect(
      await screen.findByRole('dialog', { name: 'Edit fixture 101 Front 1' }),
    ).toBeInTheDocument();
  });

  it('double-clicking the fixture type opens the dialog (the mode lives there)', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rigWith(front1) });
    await screen.findByText('Front 1');
    await user.dblClick(within(rowOf('Front 1')).getByText('Chauvet SlimPAR 56'));
    expect(await screen.findByRole('dialog', { name: /Edit fixture 101/ })).toBeInTheDocument();
  });

  it('saves a name, number, mode and a new address in order, and closes', async () => {
    const user = userEvent.setup();
    const rig = rigWith(front1);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    await user.click(screen.getByRole('button', { name: 'Edit fixture 101 Front 1' }));
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Stage left');
    const number = within(dialog).getByLabelText('No.');
    await user.clear(number);
    await user.type(number, '110');
    await user.selectOptions(within(dialog).getByLabelText('Mode'), '7-channel (7 channels)');
    const address = within(dialog).getByLabelText('Start address');
    await user.clear(address);
    await user.type(address, '40');
    expect(within(dialog).getByText('Will use 1.040–1.046 (7 channels).')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // A bigger mode is checked where the fixture will be: move first, then change the mode.
    expect(rig.calls.map((c) => c.name)).toEqual(['fixture.patch', 'fixture.update']);
    expect(rig.callsOf('fixture.patch')[0]?.input).toEqual({
      assignments: [{ id: front1.id, universe: 1, address: 40 }],
      allowOverlap: false,
    });
    expect(rig.callsOf('fixture.update')[0]?.input).toEqual({
      updates: [{ id: front1.id, number: 110, name: 'Stage left', modeId: profile.modes[1]?.id }],
      allowOverlap: false,
    });
  });

  it('applies a smaller mode before moving, and only sends what changed', async () => {
    const user = userEvent.setup();
    const big = makeFixture(profile, {
      number: 5,
      name: 'Big',
      universe: 1,
      address: 1,
      modeIndex: 1,
    });
    const rig = rigWith(big);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Big');
    await user.click(screen.getByRole('button', { name: 'Edit fixture 5 Big' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('Mode'), '3-channel (3 channels)');
    const address = within(dialog).getByLabelText('Start address');
    await user.clear(address);
    await user.type(address, '9');
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rig.calls.map((c) => c.name)).toEqual(['fixture.update', 'fixture.patch']);
    expect(rig.callsOf('fixture.update')[0]?.input).toMatchObject({
      updates: [{ id: big.id, modeId: profile.modes[0]?.id }],
    });
  });

  it('unpatches when universe and address are cleared', async () => {
    const user = userEvent.setup();
    const rig = rigWith(front1);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    await user.click(screen.getByRole('button', { name: 'Edit fixture 101 Front 1' }));
    const dialog = await screen.findByRole('dialog');
    await user.clear(within(dialog).getByLabelText('Universe'));
    await user.clear(within(dialog).getByLabelText('Start address'));
    expect(within(dialog).getByText('The fixture will not be patched.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(rig.callsOf('fixture.unpatch')).toHaveLength(1));
    expect(rig.callsOf('fixture.unpatch')[0]?.input).toEqual({ ids: [front1.id] });
    expect(rig.callsOf('fixture.update')).toHaveLength(0);
  });

  it('patches an unpatched fixture from the dialog', async () => {
    const user = userEvent.setup();
    const rig = rigWith(spare);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Spare');
    await user.click(screen.getByRole('button', { name: 'Edit fixture 200 Spare' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Universe'), '2');
    await user.type(within(dialog).getByLabelText('Start address'), '17');
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(rig.callsOf('fixture.patch')).toHaveLength(1));
    expect(rig.callsOf('fixture.patch')[0]?.input).toEqual({
      assignments: [{ id: spare.id, universe: 2, address: 17 }],
      allowOverlap: false,
    });
  });

  it('checks the form before asking the server', async () => {
    const user = userEvent.setup();
    const rig = rigWith(front1);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    await user.click(screen.getByRole('button', { name: 'Edit fixture 101 Front 1' }));
    const dialog = await screen.findByRole('dialog');
    await user.clear(within(dialog).getByLabelText('Name'));
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A name is required.');
    await user.type(within(dialog).getByLabelText('Name'), 'X');
    await user.clear(within(dialog).getByLabelText('Start address'));
    await user.type(within(dialog).getByLabelText('Start address'), '900');
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'The address must be between 1 and 512.',
      ),
    );
    expect(rig.calls).toHaveLength(0);
  });

  it('explains an overlap in the dialog and offers to double-patch', async () => {
    const user = userEvent.setup();
    const rig = rigWith(front1, front2);
    rig.handlers.set('fixture.patch', (input) => {
      if (input['allowOverlap'] !== true) {
        throw overlapError({ number: 101, name: 'Front 1' }, { number: 102, name: 'Front 2' });
      }
      return {};
    });
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    await user.click(screen.getByRole('button', { name: 'Edit fixture 101 Front 1' }));
    const dialog = await screen.findByRole('dialog');
    const address = within(dialog).getByLabelText('Start address');
    await user.clear(address);
    await user.type(address, '4');
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await within(dialog).findByText(/would overlap/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Double-patch anyway' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rig.callsOf('fixture.patch').at(-1)?.input).toMatchObject({ allowOverlap: true });
  });
});

describe('Patch: the Grid / List view toggle', () => {
  it('starts on the grid, switches to the list and back, and remembers the choice', async () => {
    const user = userEvent.setup();
    localStorage.removeItem('beacon.patch.view');
    const rig = rigWith(front1, front2, spare);
    const first = renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    const toggle = await screen.findByTestId('patch-view-toggle');
    expect(within(toggle).getByRole('button', { name: 'Grid' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('patch-grid')).toBeInTheDocument();
    expect(screen.queryByRole('grid', { name: 'Fixtures' })).toBeNull();
    // The toolbar and the summary stay.
    expect(screen.getByRole('button', { name: 'Add fixtures' })).toBeInTheDocument();
    expect(screen.getByText(/3 fixtures/)).toBeInTheDocument();

    await user.click(within(toggle).getByRole('button', { name: 'List' }));
    expect(await screen.findByRole('grid', { name: 'Fixtures' })).toBeInTheDocument();
    expect(screen.queryByTestId('patch-grid')).toBeNull();

    first.unmount();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    expect(await screen.findByRole('grid', { name: 'Fixtures' })).toBeInTheDocument();
    await user.click(
      within(screen.getByTestId('patch-view-toggle')).getByRole('button', { name: 'Grid' }),
    );
    expect(await screen.findByTestId('patch-grid')).toBeInTheDocument();
  });

  it('keeps the selection when switching view', async () => {
    const user = userEvent.setup();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rigWith(front1, front2) });
    await user.click(await screen.findByText('Front 2'));
    await user.click(screen.getByRole('button', { name: 'Grid' }));
    expect(screen.getByRole('button', { name: /^102 Front 2/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('a double-click on a fixture in the grid opens the edit dialog', async () => {
    const rig = rigWith(front1);
    const user = userEvent.setup();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    await user.click(screen.getByRole('button', { name: 'Grid' }));
    await user.dblClick(screen.getByRole('button', { name: /^101 Front 1/ }));
    expect(
      await screen.findByRole('dialog', { name: 'Edit fixture 101 Front 1' }),
    ).toBeInTheDocument();
  });
});
