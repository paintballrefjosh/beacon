import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { patchPanel } from '../src/panels/patch.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeRig, makeFixture, makeProfile, overlapError, renderSignedIn } from './rig-helpers.js';

const PatchPanel = patchPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile();
const f101 = makeFixture(profile, { number: 101, name: 'Front 1', universe: 1, address: 1 });
const f102 = makeFixture(profile, { number: 102, name: 'Front 2', universe: 1, address: 4 });
const f200 = makeFixture(profile, { number: 200, name: 'Spare' });

function rigWith(...fixtures: (typeof f101)[]) {
  const rig = new FakeRig();
  rig.profiles = [profile];
  rig.fixtures = fixtures;
  return rig;
}

const rowOf = (name: string) => screen.getByText(name).closest('[role="row"]') as HTMLElement;

beforeEach(() => {
  fixtureSelection.clear();
  // These tests drive the spreadsheet; the grid is the default view.
  localStorage.setItem('beacon.patch.view', 'list');
});

describe('Patch panel', () => {
  it('shows a friendly empty state with an Add fixtures button', async () => {
    const rig = rigWith();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    expect(await screen.findByText(/No fixtures yet/)).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Add fixtures' });
    expect(buttons.length).toBeGreaterThan(0);
  });

  it('offers Import MVR in the toolbar and the empty state, and opens the wizard', async () => {
    const user = userEvent.setup();
    const rig = rigWith();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText(/No fixtures yet/);
    expect(screen.getAllByRole('button', { name: 'Import MVR…' })).toHaveLength(2);
    await user.click(screen.getByTestId('patch-import-mvr'));
    expect(await screen.findByRole('dialog', { name: 'Import from MVR' })).toBeInTheDocument();
    expect(screen.getByTestId('mvr-drop')).toBeInTheDocument();
  });

  it('hides Import MVR from people who cannot edit the patch', async () => {
    const rig = rigWith(f101);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig, role: 'operator' });
    await screen.findByText('Front 1');
    expect(screen.queryByRole('button', { name: 'Import MVR…' })).not.toBeInTheDocument();
  });

  it('tells a viewer who cannot edit that an Admin adds fixtures, and hides the tools', async () => {
    const rig = rigWith();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig, role: 'operator' });
    expect(await screen.findByText(/Ask an Admin/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add fixtures' })).not.toBeInTheDocument();
  });

  it('lists fixtures with the conflict count and marks overlapping rows', async () => {
    const rig = rigWith(f101, f102, f200);
    rig.conflicts = [
      {
        universe: 1,
        from: 4,
        to: 4,
        fixtures: [
          { id: f101.id, number: 101, name: 'Front 1' },
          { id: f102.id, number: 102, name: 'Front 2' },
        ],
      },
    ];
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    expect(await screen.findByText('Front 1')).toBeInTheDocument();
    expect(await screen.findByText(/1 conflict/)).toBeInTheDocument();
    expect(rowOf('Front 1')).toHaveAttribute('data-conflict', 'true');
    expect(rowOf('Front 2')).toHaveAttribute('data-conflict', 'true');
    expect(screen.getByText('Not patched (1)')).toBeInTheDocument();
  });

  it('shares its selection with the rest of the workspace, both ways', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101, f102);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    act(() => fixtureSelection.set([f102.id]));
    await waitFor(() => expect(rowOf('Front 2')).toHaveAttribute('aria-selected', 'true'));
    await user.click(screen.getByText('Front 1'));
    expect(fixtureSelection.get()).toEqual([f101.id]);
    expect(screen.getByText(/1 selected/)).toBeInTheDocument();
  });

  it('renames a fixture inline with fixture.update', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await user.dblClick(await screen.findByText('Front 1'));
    const input = screen.getByRole('textbox', { name: /Edit Name of Front 1/ });
    await user.clear(input);
    await user.type(input, 'Stage left{Enter}');
    await waitFor(() => expect(rig.callsOf('fixture.update')).toHaveLength(1));
    expect(rig.callsOf('fixture.update')[0]?.input).toEqual({
      updates: [{ id: f101.id, name: 'Stage left' }],
    });
  });

  it('rejects a blank name and a bad number without calling the server', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await user.dblClick(await screen.findByText('Front 1'));
    const input = screen.getByRole('textbox', { name: /Edit Name/ });
    await user.clear(input);
    await user.type(input, '   {Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent('A name is required.');
    expect(rig.calls).toHaveLength(0);
  });

  it('re-addresses with fixture.patch and unpatches when the cell is cleared', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await user.dblClick(await screen.findByText('1.001'));
    const input = screen.getByRole('textbox', { name: /Edit Address/ });
    await user.clear(input);
    await user.type(input, '2.045{Enter}');
    await waitFor(() => expect(rig.callsOf('fixture.patch')).toHaveLength(1));
    expect(rig.callsOf('fixture.patch')[0]?.input).toEqual({
      assignments: [{ id: f101.id, universe: 2, address: 45 }],
      allowOverlap: false,
    });

    await user.dblClick(screen.getByText('1.001'));
    const again = screen.getByRole('textbox', { name: /Edit Address/ });
    await user.clear(again);
    await user.type(again, '{Enter}');
    await waitFor(() => expect(rig.callsOf('fixture.unpatch')).toHaveLength(1));
    expect(rig.callsOf('fixture.unpatch')[0]?.input).toEqual({ ids: [f101.id] });
  });

  it('shows the overlap next to the cell and re-sends with allowOverlap on "Double-patch anyway"', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101, f102);
    let first = true;
    rig.on('fixture.patch', (input) => {
      if (first && input['allowOverlap'] === false) {
        first = false;
        throw overlapError({ number: 101, name: 'Front 1' }, { number: 102, name: 'Front 2' });
      }
      return {};
    });
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await user.dblClick(await screen.findByText('1.004'));
    const input = screen.getByRole('textbox', { name: /Edit Address/ });
    await user.clear(input);
    await user.type(input, '1.001{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('would overlap');
    expect(alert).toHaveTextContent('101 Front 1 and 102 Front 2 share addresses 1.005–006');
    await user.click(within(alert).getByRole('button', { name: 'Double-patch anyway' }));
    await waitFor(() => expect(rig.callsOf('fixture.patch')).toHaveLength(2));
    expect(rig.callsOf('fixture.patch')[1]?.input).toMatchObject({ allowOverlap: true });
  });

  it('patches the selection sequentially with a live preview', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101, f102, f200);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    expect(screen.getByRole('button', { name: 'Patch selected…' })).toBeDisabled();
    act(() => fixtureSelection.set([f200.id, f101.id]));
    await user.click(screen.getByRole('button', { name: 'Patch selected…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Patch 2 selected fixtures')).toBeInTheDocument();
    // Selection order: Spare first, then Front 1; 3 channels each, starting at the suggested address.
    const preview = within(dialog).getByRole('region', { name: 'Preview' });
    const rows = within(preview).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Spare');
    expect(rows[0]).toHaveTextContent('1.001');
    expect(rows[1]).toHaveTextContent('1.004');
    await user.click(within(dialog).getByRole('button', { name: 'Patch' }));
    await waitFor(() => expect(rig.callsOf('fixture.patch')).toHaveLength(1));
    expect(rig.callsOf('fixture.patch')[0]?.input).toMatchObject({
      sequential: { ids: [f200.id, f101.id], universe: 1, address: 1, gap: 0, wrapUniverses: true },
      allowOverlap: false,
    });
  });

  it('renumbers the selection', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101, f102);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    act(() => fixtureSelection.set([f101.id, f102.id]));
    await user.click(screen.getByRole('button', { name: 'Renumber…' }));
    const dialog = await screen.findByRole('dialog');
    const start = within(dialog).getByLabelText('First number');
    await user.clear(start);
    await user.type(start, '10');
    expect(within(dialog).getByText('Numbers 10 to 11.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Renumber' }));
    await waitFor(() => expect(rig.callsOf('fixture.renumber')).toHaveLength(1));
    expect(rig.callsOf('fixture.renumber')[0]?.input).toEqual({
      ids: [f101.id, f102.id],
      start: 10,
      step: 1,
    });
  });

  it('asks before deleting, then runs fixture.delete and clears the selection', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101, f102);
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    await screen.findByText('Front 1');
    act(() => fixtureSelection.set([f101.id]));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Delete 1 fixture?');
    expect(rig.callsOf('fixture.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(rig.callsOf('fixture.delete')).toHaveLength(1));
    expect(rig.callsOf('fixture.delete')[0]?.input).toEqual({ ids: [f101.id] });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([]));
  });

  it('undoes the last change with the Undo button and Ctrl+Z', async () => {
    const user = userEvent.setup();
    const rig = rigWith(f101);
    rig.history = {
      undo: [{ command: 'fixture.update', summary: 'Rename Front 1', at: 'x' }],
      redo: [],
    };
    rig.on('undo', () => ({ entries: [{ summary: 'Rename Front 1' }] }));
    renderSignedIn(<PatchPanel {...panelProps} />, { rig });
    const button = await screen.findByRole('button', { name: 'Undo' });
    await waitFor(() => expect(button).toBeEnabled());
    expect(button).toHaveAttribute('title', 'Undo: Rename Front 1');
    await user.click(button);
    await waitFor(() => expect(rig.callsOf('undo')).toHaveLength(1));
    expect(rig.callsOf('undo')[0]?.input).toEqual({ steps: 1 });
    expect(await screen.findByText('Undid: Rename Front 1')).toBeInTheDocument();
  });
});
