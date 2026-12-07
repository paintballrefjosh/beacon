import { BeaconError } from '@beacon/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const CueSheetPanel = cueSheetPanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [
      makeCue(id, '1', {
        name: 'Intro',
        timing: { fadeSec: 3 },
      }),
      makeCue(id, '2', { name: 'Song', mode: 'tracking', notes: 'Watch the pulpit' }),
      makeCue(id, '3', { trigger: { kind: 'follow', waitSec: 4 } }),
    ]),
    makeCuelist(2, 'Offering', (id) => [makeCue(id, '1', { name: 'Plates' })]),
  ];
  return program;
}

const row = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-number="${number}"]`);
  if (!found) throw new Error(`no row for cue ${number}`);
  return found;
};
const cellOf = (number: string, col: string) => {
  const found = row(number).querySelector<HTMLElement>(`[data-col="${col}"]`);
  if (!found) throw new Error(`no ${col} cell for cue ${number}`);
  return found;
};

beforeEach(() => cueFocus.clear());

describe('Cue Sheet panel', () => {
  it('shows the cues of the first cuelist with timing, mode, trigger and notes', async () => {
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup() });
    await screen.findByRole('grid', { name: 'Cues' });
    expect(cellOf('1', 'name')).toHaveTextContent('Intro');
    expect(cellOf('1', 'fade')).toHaveTextContent('3');
    expect(screen.getByRole('button', { name: /Cue 1 mode: Blocked/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Cue 2 mode: Tracking/ })).toBeInTheDocument();
    expect(cellOf('2', 'notes')).toHaveTextContent('Watch the pulpit');
    expect(screen.getByRole('combobox', { name: 'Trigger of cue 3' })).toHaveValue('follow');
    expect(cellOf('3', 'wait')).toHaveTextContent('4 s');
    expect(cellOf('1', 'wait')).toHaveTextContent('—');
    // The first cue is selected when the tab opens with nothing selected (SPEC §5.4).
    expect(screen.getByText('3 cues, 1 selected')).toBeInTheDocument();
    expect(row('1')).toHaveAttribute('aria-selected', 'true');
  });

  it('follows the cuelist focused in the Cuelists panel', async () => {
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    cueFocus.focusCuelist(program.cuelists[1]?.id ?? null);
    await waitFor(() => expect(cellOf('1', 'name')).toHaveTextContent('Plates'));
    expect(screen.getByRole('tab', { selected: true })).toHaveAttribute(
      'data-tab',
      program.cuelists[1]?.id,
    );
  });

  it('selecting a row sets the focused cue for the Cue Editor', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(cellOf('2', 'number'));
    expect(cueFocus.get().cueId).toBe(program.cuelists[0]?.cues[1]?.id);
    expect(row('2')).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Shift>}');
    await user.click(cellOf('3', 'number'));
    await user.keyboard('{/Shift}');
    expect(screen.getByText('3 cues, 2 selected')).toBeInTheDocument();
  });

  it('edits a fade time inline: Enter saves and sends only that field', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.dblClick(cellOf('1', 'fade'));
    const input = await screen.findByRole('textbox', { name: 'Edit Fade of cue 1' });
    expect(input).toHaveValue('3');
    await user.clear(input);
    await user.type(input, '4.5{Enter}');
    await waitFor(() => expect(program.callsOf('cue.setTiming')).toHaveLength(1));
    expect(program.callsOf('cue.setTiming')[0]?.input).toEqual({
      cueId: program.cuelists[0]?.cues[0]?.id,
      timing: { fadeSec: 4.5 },
    });
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
  });

  it('Escape cancels an edit without calling the server', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.dblClick(cellOf('1', 'name'));
    const input = await screen.findByRole('textbox', { name: 'Edit Name of cue 1' });
    await user.type(input, ' extra{Escape}');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(cellOf('1', 'name')).toHaveTextContent('Intro');
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('Tab saves and moves to the next editable cell', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.dblClick(cellOf('1', 'name'));
    const input = await screen.findByRole('textbox', { name: 'Edit Name of cue 1' });
    await user.clear(input);
    await user.type(input, 'Opening{Tab}');
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: program.cuelists[0]?.cues[0]?.id,
      name: 'Opening',
    });
    // Mode is a button, so the next text cell is the fade time.
    expect(await screen.findByRole('textbox', { name: 'Edit Fade of cue 1' })).toHaveFocus();
  });

  it('keeps an invalid time open with an error and does not call the server', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.dblClick(cellOf('1', 'fade'));
    const input = await screen.findByRole('textbox', { name: 'Edit Fade of cue 1' });
    await user.clear(input);
    await user.type(input, 'soon{Enter}');
    expect(
      await screen.findByText('Enter a time in seconds from 0 to 3600, like 2 or 1.5.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Edit Fade of cue 1' })).toBeInTheDocument();
    expect(program.callsOf('cue.setTiming')).toHaveLength(0);
  });

  it('shows a server refusal beside the cell, for example a taken cue number', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('cue.move', () => {
      throw new BeaconError('CONFLICT', 'Cue number 2 is already used');
    });
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.dblClick(cellOf('1', 'number'));
    const input = await screen.findByRole('textbox', { name: 'Edit Cue of cue 1' });
    await user.clear(input);
    await user.type(input, '2{Enter}');
    expect(await screen.findByText('Cue number 2 is already used')).toBeInTheDocument();
  });

  it('toggles the mode, trigger, link and mark', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const ids = program.cuelists[0]?.cues.map((c) => c.id) ?? [];

    await user.click(screen.getByRole('button', { name: /Cue 1 mode: Blocked/ }));
    await waitFor(() => expect(program.callsOf('cue.setMode')).toHaveLength(1));
    expect(program.callsOf('cue.setMode')[0]?.input).toEqual({ cueId: ids[0], mode: 'tracking' });

    await user.selectOptions(screen.getByRole('combobox', { name: 'Trigger of cue 2' }), 'wait');
    await waitFor(() => expect(program.callsOf('cue.setTiming')).toHaveLength(1));
    expect(program.callsOf('cue.setTiming')[0]?.input).toEqual({
      cueId: ids[1],
      trigger: { kind: 'wait', waitSec: 0 },
    });

    await user.selectOptions(screen.getByRole('combobox', { name: 'Link of cue 1' }), ids[2] ?? '');
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: ids[0],
      link: { cueId: ids[2] },
    });

    await user.click(screen.getByRole('button', { name: 'Mark of cue 3' }));
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(2));
    expect(program.callsOf('cue.update')[1]?.input).toEqual({ cueId: ids[2], markEnabled: false });
  });

  it('Add cue asks: after the selected cue or at the end (no Insert after button)', async () => {
    const user = userEvent.setup();
    const program = setup();
    const created = makeCue(program.cuelists[0]?.id ?? ('' as never), '4');
    program.on('cue.create', () => created);
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    expect(screen.queryByRole('button', { name: 'Insert after' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Add cue' }));
    await user.click(await screen.findByRole('menuitem', { name: 'At the end of the cuelist' }));
    await waitFor(() => expect(program.callsOf('cue.create')).toHaveLength(1));
    expect(program.callsOf('cue.create')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
    });

    await user.click(cellOf('2', 'number'));
    await user.click(screen.getByRole('button', { name: 'Add cue' }));
    await user.click(await screen.findByRole('menuitem', { name: 'After cue 2' }));
    await waitFor(() => expect(program.callsOf('cue.create')).toHaveLength(2));
    expect(program.callsOf('cue.create')[1]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
      afterCueId: program.cuelists[0]?.cues[1]?.id,
    });
  });

  it('deletes the selected cues after confirming, and says which', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(cellOf('1', 'number'));
    await user.keyboard('{Delete}');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Delete 1 cue?');
    expect(program.callsOf('cue.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('cue.delete')).toHaveLength(1));
    expect(program.callsOf('cue.delete')[0]?.input).toEqual({
      cueIds: [program.cuelists[0]?.cues[0]?.id],
    });
  });

  it('renumbers all cues from a start number and step, from the tab menu', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    expect(screen.queryByRole('button', { name: 'Renumber…' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Options for cuelist Worship Set/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Renumber cues…' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Renumber all 3 cues');
    const start = within(dialog).getByLabelText('First cue number');
    await user.clear(start);
    await user.type(start, '10');
    const step = within(dialog).getByLabelText('Step');
    await user.clear(step);
    await user.type(step, '5');
    await user.click(within(dialog).getByRole('button', { name: 'Renumber…' }));
    await waitFor(() => expect(program.callsOf('cue.renumber')).toHaveLength(1));
    expect(program.callsOf('cue.renumber')[0]?.input).toMatchObject({
      cuelistId: program.cuelists[0]?.id,
    });
  });

  it('is read only for an Operator: no editing controls, cells do not open', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('grid', { name: 'Cues' });
    expect(screen.queryByRole('button', { name: 'Add cue' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Renumber…' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Cue 1 mode: Blocked/ })).toBeDisabled();
    await user.dblClick(cellOf('1', 'name'));
    expect(screen.queryByRole('textbox', { name: /^Edit Name/ })).not.toBeInTheDocument();
    // A read-only double-click shows the whole cue instead.
    const dialog = await screen.findByRole('dialog', { name: /^Edit cue 1/ });
    expect(within(dialog).queryByRole('button', { name: 'OK' })).not.toBeInTheDocument();
  });

  it('says so when there are no cuelists, or a cuelist has no cues', async () => {
    const program = setup();
    program.cuelists = [makeCuelist(1, 'Empty')];
    const first = renderProgram(<CueSheetPanel {...panelProps} />, { program });
    expect(await screen.findByText('This cuelist has no cues yet.')).toBeInTheDocument();
    first.unmount();

    const none = setup();
    none.cuelists = [];
    renderProgram(<CueSheetPanel {...panelProps} />, { program: none });
    expect(await screen.findByText(/no cuelists/i)).toBeInTheDocument();
  });
});
