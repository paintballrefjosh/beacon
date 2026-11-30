import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cuelistTabsPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueClipboard } from '../src/state/cue-clipboard.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const CuePanel = cuelistTabsPanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [
      makeCue(id, '1', { name: 'Intro', notes: 'Slow', timing: { fadeSec: 3 } }),
      makeCue(id, '2', { name: 'Song', timing: { fadeSec: 2 } }),
      makeCue(id, '3', { name: 'Close' }),
    ]),
  ];
  return program;
}

const row = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-number="${number}"]`);
  if (!found) throw new Error(`no row for cue ${number}`);
  return found;
};

async function openEdit(number: string) {
  fireEvent.contextMenu(row(number), { clientX: 40, clientY: 60 });
  const menu = await screen.findByRole('menu', { name: 'Cue actions' });
  const items = within(menu).getAllByRole('menuitem');
  expect(items[0]).toHaveTextContent('Edit…');
  await userEvent.setup().click(items[0] as HTMLElement);
  return screen.findByRole('dialog', { name: /^Edit cue/ });
}

beforeEach(() => {
  cueFocus.clear();
  cueClipboard.clear();
});

describe('Cue Edit dialog', () => {
  it('opens from the right-click menu on that cue, with every tab', async () => {
    renderProgram(<CuePanel {...panelProps} />, { program: setup() });
    await screen.findByRole('grid', { name: 'Cues' });
    const dialog = await openEdit('2');
    expect(dialog).toHaveTextContent('Edit cue 2 · Song');
    expect(
      within(dialog)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['General', 'Timing', 'Contents', 'Effects']);
    expect(within(dialog).getByLabelText('Cue', { exact: true })).toHaveValue('2');
    expect(within(dialog).getByLabelText('Name', { exact: true })).toHaveValue('Song');
  });

  it('OK sends only what changed, as one cue.update', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dialog = await openEdit('2');
    const name = within(dialog).getByLabelText('Name', { exact: true });
    await user.clear(name);
    await user.type(name, 'Song One');
    await user.click(within(dialog).getByRole('tab', { name: 'Timing' }));
    const fade = within(dialog).getByLabelText('Fade time (seconds)');
    await user.clear(fade);
    await user.type(fade, '5');
    await user.selectOptions(within(dialog).getByLabelText('Trigger', { exact: true }), 'follow');
    const wait = within(dialog).getByLabelText('Wait (seconds)');
    await user.clear(wait);
    await user.type(wait, '1.5');
    await user.click(within(dialog).getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(program.callsOf('cue.update')).toHaveLength(1);
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: program.cuelists[0]?.cues[1]?.id,
      name: 'Song One',
      timing: { fadeSec: 5 },
      trigger: { kind: 'follow', waitSec: 1.5 },
    });
  });

  it('Cancel sends nothing', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dialog = await openEdit('1');
    await user.type(within(dialog).getByLabelText('Name', { exact: true }), ' two');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('Apply saves and stays open; an invalid number keeps OK off', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dialog = await openEdit('1');
    expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText('Name', { exact: true }), '!');
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(screen.getByRole('dialog', { name: /^Edit cue/ })).toBeInTheDocument();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Apply' })).toBeDisabled(),
    );
    const number = within(dialog).getByLabelText('Cue', { exact: true });
    await user.clear(number);
    await user.type(number, 'abc');
    expect(within(dialog).getByRole('button', { name: 'OK' })).toBeDisabled();
    expect(dialog).toHaveTextContent('A cue number is a positive number');
  });

  it('shows a server error and stays open', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('cue.update', () => {
      throw new Error('Cue number 3 is taken');
    });
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dialog = await openEdit('1');
    const number = within(dialog).getByLabelText('Cue', { exact: true });
    await user.clear(number);
    await user.type(number, '3');
    await user.click(within(dialog).getByRole('button', { name: 'OK' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /^Edit cue/ })).toBeInTheDocument();
  });

  it('is read only for an Operator: no OK or Apply, fields disabled', async () => {
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('grid', { name: 'Cues' });
    const dialog = await openEdit('1');
    expect(within(dialog).getByLabelText('Name', { exact: true })).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'OK' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('is read only while Show Lock is on', async () => {
    const program = setup();
    program.showLocked = true;
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await waitFor(() => expect(row('1')).toHaveAttribute('draggable', 'false'));
    const dialog = await openEdit('1');
    expect(within(dialog).getByLabelText('Name', { exact: true })).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'OK' })).not.toBeInTheDocument();
  });

  it('a double-click on a table row opens it, except on a cell edited in place', async () => {
    const user = userEvent.setup();
    renderProgram(<CuePanel {...panelProps} />, { program: setup() });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.dblClick(row('2').querySelector('[data-col="name"]') as HTMLElement);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Edit Name of cue 2' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.dblClick(row('3').querySelector('[data-col="fx"]') as HTMLElement);
    expect(await screen.findByRole('dialog', { name: /^Edit cue 3/ })).toBeInTheDocument();
  });

  it('opens from a card of the horizontal strip too', async () => {
    const user = userEvent.setup();
    renderProgram(<CuePanel {...panelProps} />, { program: setup() });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(screen.getByRole('button', { name: /Horizontal/ }));
    await screen.findByRole('listbox', { name: /cues/i });
    const card = document.querySelector<HTMLElement>('[role="option"][data-number="3"]');
    if (!card) throw new Error('no card');
    fireEvent.contextMenu(card, { clientX: 30, clientY: 30 });
    const menu = await screen.findByRole('menu', { name: 'Cue actions' });
    await user.click(within(menu).getAllByRole('menuitem')[0] as HTMLElement);
    expect(await screen.findByRole('dialog', { name: /^Edit cue 3/ })).toBeInTheDocument();
  });
});
