import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { BeaconError } from '@beacon/core';
import type { Group } from '@beacon/core';
import { groupsPanel } from '../src/panels/groups.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, makeGroup, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const GroupsPanel = groupsPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile();
const f1 = makeFixture(profile, { number: 1, name: 'Front 1', universe: 1, address: 1 });
const f2 = makeFixture(profile, { number: 2, name: 'Front 2', universe: 1, address: 4 });
const f3 = makeFixture(profile, { number: 3, name: 'Back 1', universe: 1, address: 7 });

function setup() {
  const program = new FakeProgram();
  program.rig.profiles = [profile];
  program.rig.fixtures = [f1, f2, f3];
  program.groups = [
    makeGroup(1, 'Front', [f2.id, f1.id], '#e5484d'),
    makeGroup(2, 'Back', [f3.id]),
    makeGroup(3, 'Gone', []),
  ];
  return program;
}

const tile = (name: RegExp) => screen.getByRole('button', { name });

beforeEach(() => fixtureSelection.clear());

describe('Groups panel', () => {
  it('shows a big tile per group with number, name and fixture count', async () => {
    renderProgram(<GroupsPanel {...panelProps} />, { program: setup() });
    const front = await screen.findByRole('button', { name: /Front/ });
    expect(front).toHaveTextContent('1');
    expect(front).toHaveTextContent('2 fixtures');
    expect(tile(/Back/)).toHaveTextContent('1 fixture');
    expect(tile(/Gone/)).toHaveTextContent('0 fixtures');
  });

  it('tap selects the fixtures in the group order; shift-tap adds', async () => {
    const user = userEvent.setup();
    renderProgram(<GroupsPanel {...panelProps} />, { program: setup() });
    await user.click(await screen.findByRole('button', { name: /Front/ }));
    // Group order is kept: it drives effect phase.
    expect(fixtureSelection.get()).toEqual([f2.id, f1.id]);
    expect(tile(/Front/)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('2 fixtures selected')).toBeInTheDocument();

    await user.keyboard('{Shift>}');
    await user.click(tile(/Back/));
    await user.keyboard('{/Shift}');
    expect(fixtureSelection.get()).toEqual([f2.id, f1.id, f3.id]);

    // A plain tap replaces the selection again.
    await user.click(tile(/Back/));
    expect(fixtureSelection.get()).toEqual([f3.id]);
  });

  it('skips group members that no longer exist in the venue', async () => {
    const program = setup();
    program.groups = [makeGroup(1, 'Stale', [f1.id, 'deleted-fixture' as never])];
    const user = userEvent.setup();
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    const stale = await screen.findByRole('button', { name: /Stale/ });
    await waitFor(() => expect(stale).toHaveTextContent('1 fixture'));
    await user.click(stale);
    expect(fixtureSelection.get()).toEqual([f1.id]);
  });

  it('records a new group from the selection, keeping its order', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('group.record', () => ({
      created: true,
      group: makeGroup(4, 'Stage left', [f3.id, f1.id]),
    }));
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: /Front/ });
    const record = screen.getByRole('button', { name: 'Record group' });
    expect(record).toBeDisabled();

    fixtureSelection.set([f3.id, f1.id]);
    await waitFor(() => expect(record).toBeEnabled());
    await user.click(record);
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Stage left');
    await user.click(within(dialog).getByRole('radio', { name: '#3e63dd' }));
    await user.click(within(dialog).getByRole('button', { name: 'Record' }));

    await waitFor(() => expect(program.callsOf('group.record')).toHaveLength(1));
    expect(program.callsOf('group.record')[0]?.input).toEqual({
      fixtureIds: [f3.id, f1.id],
      name: 'Stage left',
      color: '#3e63dd',
    });
    expect(await screen.findByText('Recorded group Stage left')).toBeInTheDocument();
  });

  it('asks before overwriting an existing group', async () => {
    const user = userEvent.setup();
    const program = setup();
    const back = program.groups[1];
    program.on('group.record', () => ({ created: false, group: back }));
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: /Front/ });
    fixtureSelection.set([f1.id, f2.id]);
    await user.click(await screen.findByRole('button', { name: 'Record group' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByRole('combobox'), `Overwrite 2 Back`);
    await user.click(within(dialog).getByRole('button', { name: 'Overwrite…' }));
    // Nothing is sent until the second, explicit step.
    expect(program.callsOf('group.record')).toHaveLength(0);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Overwrite group 2 Back with the current selection? Members: 1 before, 2 after.',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Overwrite' }));
    await waitFor(() => expect(program.callsOf('group.record')).toHaveLength(1));
    expect(program.callsOf('group.record')[0]?.input).toEqual({
      fixtureIds: [f1.id, f2.id],
      groupId: back?.id,
    });
  });

  it('renames, renumbers and recolors in edit mode, sending only what changed', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: /Front/ });
    await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
    await user.click(tile(/Front/));
    // Edit mode does not change the selection.
    expect(fixtureSelection.get()).toEqual([]);
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Front wash');
    const number = within(dialog).getByLabelText('Number');
    await user.clear(number);
    await user.type(number, '7');
    await user.click(within(dialog).getByRole('radio', { name: 'No color' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(program.callsOf('group.update')).toHaveLength(1));
    expect(program.callsOf('group.update')[0]?.input).toEqual({
      groupId: program.groups[0]?.id,
      name: 'Front wash',
      number: 7,
      color: null,
    });
  });

  it('shows a refusal (duplicate number) inside the dialog and keeps it open', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('group.update', () => {
      throw new BeaconError('CONFLICT', 'Group number 2 is already used');
    });
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: /Front/ });
    await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
    await user.click(tile(/Front/));
    const dialog = await screen.findByRole('dialog');
    const number = within(dialog).getByLabelText('Number');
    await user.clear(number);
    await user.type(number, '2');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Group number 2 is already used')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('validates the number before calling the server', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: /Front/ });
    await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
    await user.click(tile(/Front/));
    const dialog = await screen.findByRole('dialog');
    const number = within(dialog).getByLabelText('Number');
    await user.clear(number);
    await user.type(number, 'abc');
    expect(within(dialog).getByText('Use a whole number from 1 to 999999.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('deletes a group after a confirmation', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: /Front/ });
    await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
    await user.click(tile(/Gone/));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }),
    );
    const confirm = await screen.findByRole('dialog');
    expect(confirm).toHaveTextContent('Delete group Gone?');
    expect(program.callsOf('group.delete')).toHaveLength(0);
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('group.delete')).toHaveLength(1));
    expect(program.callsOf('group.delete')[0]?.input).toEqual({ groupId: program.groups[2]?.id });
  });

  it('is a plain selection pool for someone who cannot edit', async () => {
    const user = userEvent.setup();
    renderProgram(<GroupsPanel {...panelProps} />, { program: setup(), role: 'operator' });
    await user.click(await screen.findByRole('button', { name: /Back/ }));
    expect(fixtureSelection.get()).toEqual([f3.id]);
    expect(screen.queryByRole('button', { name: 'Record group' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit tiles' })).not.toBeInTheDocument();
  });

  it('shows an empty state', async () => {
    const program = setup();
    program.groups = [];
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    expect(await screen.findByText(/No groups yet/)).toBeInTheDocument();
  });

  it('undoes from the keyboard with Ctrl+Z', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.rig.history = {
      undo: [{ command: 'group.create', summary: 'Create group', at: '2026-01-01T00:00:00.000Z' }],
      redo: [],
    };
    program.on('undo', () => ({ entries: [{ summary: 'Create group' }] }));
    renderProgram(<GroupsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: /Back/ }));
    await user.keyboard('{Control>}z{/Control}');
    await waitFor(() => expect(program.callsOf('undo')).toHaveLength(1));
    expect(program.callsOf('undo')[0]?.input).toEqual({ steps: 1 });
    expect(await screen.findByText('Undone: Create group')).toBeInTheDocument();
  });

  describe('nested groups', () => {
    /** "All" holds fixture 3, then Front (fixtures 2, 1): Front sits inside All. */
    function nested() {
      const program = setup();
      const [front, back, gone] = program.groups as [Group, Group, Group];
      const all = {
        ...makeGroup(4, 'All', [f3.id]),
        members: [{ fixtureId: f3.id }, { groupId: front.id }],
      } as Group;
      program.groups = [front, back, gone, all];
      return { program, front, back, gone, all };
    }

    it('shows a "contains N groups" hint and the resolved fixture count', async () => {
      renderProgram(<GroupsPanel {...panelProps} />, { program: nested().program });
      const all = await screen.findByRole('button', { name: /All/ });
      expect(all).toHaveTextContent('3 fixtures');
      expect(all).toHaveTextContent('Contains 1 group');
      expect(tile(/Front/)).not.toHaveTextContent('Contains');
    });

    it('tap selects the resolved fixtures in order, shift-tap adds, duplicates once', async () => {
      const user = userEvent.setup();
      renderProgram(<GroupsPanel {...panelProps} />, { program: nested().program });
      await user.click(await screen.findByRole('button', { name: /All/ }));
      expect(fixtureSelection.get()).toEqual([f3.id, f2.id, f1.id]);
      expect(tile(/All/)).toHaveAttribute('aria-pressed', 'true');
      // The parent is the selected group, so the nested one is not shown as active.
      fixtureSelection.clear();
      await user.click(tile(/Back/));
      await user.keyboard('{Shift>}');
      await user.click(tile(/All/));
      await user.keyboard('{/Shift}');
      expect(fixtureSelection.get()).toEqual([f3.id, f2.id, f1.id]);
    });

    it('adds a group to a group and saves the members in order', async () => {
      const user = userEvent.setup();
      const { program, back, all } = nested();
      renderProgram(<GroupsPanel {...panelProps} />, { program });
      await screen.findByRole('button', { name: /All/ });
      await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
      await user.click(tile(/All/));
      const dialog = await screen.findByRole('dialog');
      const members = within(dialog).getByTestId('group-members');
      expect(within(members).getAllByRole('listitem')).toHaveLength(2);
      await user.selectOptions(
        within(dialog).getByRole('combobox', { name: 'Add a group to this group' }),
        '2 Back',
      );
      expect(within(members).getAllByRole('listitem')).toHaveLength(3);
      // Move Back to the top with the keyboard-accessible buttons.
      await user.click(within(dialog).getByRole('button', { name: 'Move 2 Back up' }));
      await user.click(within(dialog).getByRole('button', { name: 'Move 2 Back up' }));
      expect(within(dialog).getByRole('button', { name: 'Move 2 Back up' })).toBeDisabled();
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(program.callsOf('group.update')).toHaveLength(1));
      expect(program.callsOf('group.update')[0]?.input).toEqual({
        groupId: all.id,
        members: [{ groupId: back.id }, { fixtureId: f3.id }, { groupId: program.groups[0]?.id }],
      });
    });

    it('does not offer a group that would make a loop, or one already inside', async () => {
      const user = userEvent.setup();
      const { program } = nested();
      renderProgram(<GroupsPanel {...panelProps} />, { program });
      await screen.findByRole('button', { name: /Front/ });
      await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
      // Front lives inside All: All cannot be added to Front, and Front is not offered to itself.
      await user.click(tile(/Front/));
      const dialog = await screen.findByRole('dialog');
      const options = within(
        within(dialog).getByRole('combobox', { name: 'Add a group to this group' }),
      )
        .getAllByRole('option')
        .map((o) => o.textContent);
      expect(options).toEqual(['Add a group…', '2 Back', '3 Gone']);
    });

    it('adds the selected fixtures, skipping ones the group already lists', async () => {
      const user = userEvent.setup();
      const { program, back } = nested();
      renderProgram(<GroupsPanel {...panelProps} />, { program });
      await screen.findByRole('button', { name: /Back/ });
      fixtureSelection.set([f3.id, f1.id]);
      await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
      await user.click(tile(/Back/));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Add 1 selected fixture' }));
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(program.callsOf('group.update')).toHaveLength(1));
      expect(program.callsOf('group.update')[0]?.input).toEqual({
        groupId: back.id,
        members: [{ fixtureId: f3.id }, { fixtureId: f1.id }],
      });
    });

    it('removes a member', async () => {
      const user = userEvent.setup();
      const { program, all } = nested();
      renderProgram(<GroupsPanel {...panelProps} />, { program });
      await screen.findByRole('button', { name: /All/ });
      await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
      await user.click(tile(/All/));
      const dialog = await screen.findByRole('dialog');
      await user.click(
        within(dialog).getByRole('button', { name: 'Remove 1 Front from this group' }),
      );
      await user.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(program.callsOf('group.update')).toHaveLength(1));
      expect(program.callsOf('group.update')[0]?.input).toEqual({
        groupId: all.id,
        members: [{ fixtureId: f3.id }],
      });
    });
  });

  describe('plan icon', () => {
    it('shows "Show on plan" and "Remove from plan" for someone who can edit the patch', async () => {
      const user = userEvent.setup();
      const program = setup();
      // Fixtures 1 and 2 sit on the plan; the icon goes above them.
      program.rig.fixtures = [
        { ...f1, position: { x: -2, y: 3, z: 0 } },
        { ...f2, position: { x: 2, y: 5, z: 0 } },
        f3,
      ];
      program.on('group.iconPlace', (input) => ({
        ...program.groups[0],
        planIcon: { x: input['x'], y: input['y'] },
      }));
      renderProgram(<GroupsPanel {...panelProps} />, { program });
      await screen.findByRole('button', { name: /Front/ });
      await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
      await user.click(tile(/Front/));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Show on plan' }));
      await waitFor(() => expect(program.callsOf('group.iconPlace')).toHaveLength(1));
      // Centered over the fixtures, one meter above the highest.
      expect(program.callsOf('group.iconPlace')[0]?.input).toEqual({
        groupId: program.groups[0]?.id,
        x: 0,
        y: 6,
      });
    });

    it('offers Remove from plan when the group has an icon, and marks the tile', async () => {
      const user = userEvent.setup();
      const program = setup();
      program.groups = [{ ...program.groups[0], planIcon: { x: 1, y: 2 } } as Group];
      renderProgram(<GroupsPanel {...panelProps} />, { program });
      expect(await screen.findByRole('button', { name: /Front/ })).toHaveTextContent('On plan');
      await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
      await user.click(tile(/Front/));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Remove from plan' }));
      await waitFor(() => expect(program.callsOf('group.iconRemove')).toHaveLength(1));
      expect(program.callsOf('group.iconRemove')[0]?.input).toEqual({
        groupIds: [program.groups[0]?.id],
      });
    });

    it('hides the option from a Programmer, who lacks patch.edit', async () => {
      const user = userEvent.setup();
      renderProgram(<GroupsPanel {...panelProps} />, { program: setup(), role: 'programmer' });
      await screen.findByRole('button', { name: /Front/ });
      await user.click(screen.getByRole('button', { name: 'Edit tiles' }));
      await user.click(tile(/Front/));
      const dialog = await screen.findByRole('dialog');
      expect(
        within(dialog).queryByRole('button', { name: 'Show on plan' }),
      ).not.toBeInTheDocument();
    });
  });
});
