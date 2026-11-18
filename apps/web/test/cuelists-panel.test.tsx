import { BeaconError } from '@beacon/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cuelistsPanel } from '../src/panels/cuelists.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const CuelistsPanel = cuelistsPanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [makeCue(id, '1'), makeCue(id, '2'), makeCue(id, '3')], {
      priority: 5,
      wrap: true,
    }),
    makeCuelist(2, 'Offering', (id) => [makeCue(id, '1')]),
  ];
  return program;
}

beforeEach(() => cueFocus.clear());

describe('Cuelists panel', () => {
  it('lists cuelists with number, name and cue count', async () => {
    renderProgram(<CuelistsPanel {...panelProps} />, { program: setup() });
    const worship = await screen.findByRole('button', { name: /Cuelist 1 Worship Set/ });
    expect(worship).toHaveTextContent('3 cues');
    expect(worship).toHaveTextContent('HTP');
    expect(worship).toHaveTextContent('priority 5');
    expect(worship).toHaveTextContent('wraps');
    expect(screen.getByRole('button', { name: /Cuelist 2 Offering/ })).toHaveTextContent('1 cue');
    expect(screen.getByText('2 cuelists')).toBeInTheDocument();
  });

  it('selecting a cuelist sets the shared cue focus', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: /Cuelist 2 Offering/ }));
    expect(cueFocus.get()).toEqual({ cuelistId: program.cuelists[1]?.id, cueId: null });
    expect(screen.getByRole('button', { name: /Cuelist 2 Offering/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('runs GO, Back and Release on the right cuelist and focuses it', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: 'GO Offering' });
    await user.click(screen.getByRole('button', { name: 'GO Offering' }));
    await user.click(screen.getByRole('button', { name: 'Back Worship Set' }));
    await user.click(screen.getByRole('button', { name: 'Release Worship Set' }));
    await waitFor(() =>
      expect(program.calls.map((c) => c.name)).toEqual([
        'cuelist.go',
        'cuelist.back',
        'cuelist.release',
      ]),
    );
    const [offering, worship] = [program.cuelists[1]?.id, program.cuelists[0]?.id];
    expect(program.calls.map((c) => c.input)).toEqual([
      { cuelistId: offering },
      { cuelistId: worship },
      { cuelistId: worship },
    ]);
    expect(cueFocus.get().cuelistId).toBe(worship);
  });

  it('shows a failed transport as a toast', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('cuelist.go', () => {
      throw new BeaconError('NOT_FOUND', 'The cuelist has no cues to run');
    });
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'GO Worship Set' }));
    expect(await screen.findByText('The cuelist has no cues to run')).toBeInTheDocument();
  });

  it('creates a cuelist with its properties and focuses it', async () => {
    const user = userEvent.setup();
    const program = setup();
    const created = makeCuelist(3, 'Closing');
    program.on('cuelist.create', () => created);
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'New cuelist' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Closing');
    await user.type(within(dialog).getByLabelText('Priority'), '2');
    await user.selectOptions(within(dialog).getByLabelText('Intensity merge'), 'LTP');
    await user.selectOptions(
      within(dialog).getByLabelText('Fixtures a cue does not record'),
      'hold',
    );
    const release = within(dialog).getByLabelText('Release time (s)');
    await user.clear(release);
    await user.type(release, '3.5');
    const master = within(dialog).getByLabelText('Master level (%)');
    await user.clear(master);
    await user.type(master, '80');
    await user.click(within(dialog).getByRole('checkbox'));
    await user.click(within(dialog).getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(program.callsOf('cuelist.create')).toHaveLength(1));
    expect(program.callsOf('cuelist.create')[0]?.input).toEqual({
      name: 'Closing',
      priority: 2, // typed after the "0" that was already there ("02")
      intensityMerge: 'LTP',
      unrecordedFixtures: 'hold',
      releaseTimeSec: 3.5,
      wrap: true,
      masterLevel: 0.8,
    });
    await waitFor(() => expect(cueFocus.get().cuelistId).toBe(created.id));
  });

  it('refuses a blank name and a bad priority without calling the server', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'New cuelist' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Create' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Name'), 'X');
    const priority = within(dialog).getByLabelText('Priority');
    await user.clear(priority);
    await user.type(priority, '5000');
    expect(within(dialog).getByText('Use a whole number from -1000 to 1000.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Create' })).toBeDisabled();
    expect(program.callsOf('cuelist.create')).toHaveLength(0);
  });

  it('edits properties and sends the whole settings with the changed number', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Edit Worship Set' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Worship Set');
    expect(within(dialog).getByLabelText('Priority')).toHaveValue('5');
    expect(within(dialog).getByRole('checkbox')).toBeChecked();
    const number = within(dialog).getByLabelText('Number');
    await user.clear(number);
    await user.type(number, '9');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(program.callsOf('cuelist.update')).toHaveLength(1));
    expect(program.callsOf('cuelist.update')[0]?.input).toMatchObject({
      cuelistId: program.cuelists[0]?.id,
      name: 'Worship Set',
      number: 9,
      priority: 5,
      wrap: true,
    });
  });

  it('shows a refusal such as a taken number inside the dialog', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('cuelist.update', () => {
      throw new BeaconError('CONFLICT', 'Cuelist number 2 is already used');
    });
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Edit Worship Set' }));
    const dialog = await screen.findByRole('dialog');
    const number = within(dialog).getByLabelText('Number');
    await user.clear(number);
    await user.type(number, '2');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('Cuelist number 2 is already used')).toBeInTheDocument();
  });

  it('duplicates a cuelist and focuses the copy', async () => {
    const user = userEvent.setup();
    const program = setup();
    const copy = makeCuelist(3, 'Worship Set copy');
    program.on('cuelist.duplicate', () => copy);
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Duplicate Worship Set' }));
    await waitFor(() => expect(program.callsOf('cuelist.duplicate')).toHaveLength(1));
    expect(program.callsOf('cuelist.duplicate')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
    });
    expect(cueFocus.get().cuelistId).toBe(copy.id);
    expect(await screen.findByText('Created Worship Set copy')).toBeInTheDocument();
  });

  it('deletes a cuelist only after confirming, naming how many cues go with it', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Delete Worship Set' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Delete cuelist Worship Set?');
    expect(dialog).toHaveTextContent('This also deletes its 3 cues.');
    expect(program.callsOf('cuelist.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('cuelist.delete')).toHaveLength(1));
    expect(program.callsOf('cuelist.delete')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
    });
  });

  it('gives Operators the list and the transport but no editing', async () => {
    renderProgram(<CuelistsPanel {...panelProps} />, { program: setup(), role: 'operator' });
    expect(await screen.findByRole('button', { name: 'GO Worship Set' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Back Worship Set' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Release Worship Set' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'New cuelist' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit Worship Set' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete Worship Set' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('shows an empty state with a create button', async () => {
    const program = setup();
    program.cuelists = [];
    renderProgram(<CuelistsPanel {...panelProps} />, { program });
    expect(await screen.findByText(/No cuelists yet/)).toBeInTheDocument();
  });
});
