import { createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cuelistTabsPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueClipboard } from '../src/state/cue-clipboard.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const CuePanel = cuelistTabsPanel.component;
const panelProps = {} as PanelProps;

function setup(numbers = ['1', '2', '3']) {
  const program = new FakeProgram();
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) =>
      numbers.map((number, index) =>
        makeCue(id, number, {
          name: ['Intro', 'Song', 'Close', 'Extra'][index] ?? `Cue ${number}`,
          timing: { fadeSec: index + 1 },
        }),
      ),
    ),
    makeCuelist(2, 'Offering', (id) => [makeCue(id, '1', { name: 'Plates' })]),
  ];
  program.on('cue.paste', () => ({ created: [], updated: [] }));
  program.on('cue.create', () => makeCue(program.cuelists[0]?.id as never, '9'));
  return program;
}

const row = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-number="${number}"]`);
  if (!found) throw new Error(`no row for cue ${number}`);
  return found;
};

const idOf = (program: FakeProgram, list: number, index: number) =>
  program.cuelists[list]?.cues[index]?.id;

/**
 * A drag event over `el`, with the pointer in its first or second half. jsdom has no layout and
 * its drag events carry no coordinates, so both are supplied here.
 */
function drag(
  type: 'dragOver' | 'drop',
  el: HTMLElement,
  dataTransfer: object,
  half: 'before' | 'after',
) {
  el.getBoundingClientRect = () =>
    ({ top: 100, left: 100, width: 20, height: 20, right: 120, bottom: 120 }) as DOMRect;
  const event = createEvent[type](el, { dataTransfer });
  const at = half === 'before' ? 101 : 119;
  Object.defineProperty(event, 'clientX', { value: at });
  Object.defineProperty(event, 'clientY', { value: at });
  fireEvent(el, event);
}

async function openMenu(number: string) {
  fireEvent.contextMenu(row(number), { clientX: 40, clientY: 60 });
  return screen.findByRole('menu', { name: 'Cue actions' });
}

const item = (name: string) => {
  const found = within(screen.getByRole('menu')).getAllByRole('menuitem');
  const match = found.find((el) => el.querySelector('span')?.textContent === name);
  if (!match) throw new Error(`no menu item ${name}`);
  return match;
};

beforeEach(() => {
  cueFocus.clear();
  cueClipboard.clear();
});

describe('Cue context menu', () => {
  it('opens on a right-click, selects the cue under the pointer and lists the actions', async () => {
    renderProgram(<CuePanel {...panelProps} />, { program: setup() });
    await screen.findByRole('grid', { name: 'Cues' });
    const menu = await openMenu('2');
    expect(row('2')).toHaveAttribute('aria-selected', 'true');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((el) => el.getAttribute('data-id')),
    ).toEqual([
      'edit',
      'openEditor',
      'copy',
      'cut',
      'paste',
      'pasteSpecial',
      'delete',
      'insertBefore',
      'insertAfter',
      'duplicate',
    ]);
    // Nothing is on the clipboard yet.
    expect(item('Paste')).toHaveAttribute('aria-disabled', 'true');
    expect(item('Paste Special…')).toHaveAttribute('aria-disabled', 'true');
    expect(item('Copy')).not.toHaveAttribute('aria-disabled');
  });

  it('closes with Escape and keeps the selection', async () => {
    const user = userEvent.setup();
    renderProgram(<CuePanel {...panelProps} />, { program: setup() });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('2');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(row('2')).toHaveAttribute('aria-selected', 'true');
  });

  it('copies a cue and pastes it after another one as a new cue', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('1');
    await user.click(item('Copy'));
    await openMenu('3');
    await user.click(item('Paste'));
    await waitFor(() => expect(program.callsOf('cue.paste')).toHaveLength(1));
    const input = program.callsOf('cue.paste')[0]?.input as {
      cuelistId: string;
      afterCueId: string;
      insert: { name: string; timing: { fadeSec: number } }[];
    };
    expect(input.cuelistId).toBe(program.cuelists[0]?.id);
    expect(input.afterCueId).toBe(idOf(program, 0, 2));
    expect(input.insert).toHaveLength(1);
    expect(input.insert[0]).toMatchObject({ name: 'Intro', timing: { fadeSec: 1 } });
  });

  it('pastes into another cuelist (the clipboard survives a tab change)', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('1');
    await user.click(item('Copy'));
    await user.click(screen.getByRole('tab', { name: /Offering/ }));
    await waitFor(() => expect(row('1')).toHaveTextContent('Plates'));
    await openMenu('1');
    await user.click(item('Paste'));
    await waitFor(() => expect(program.callsOf('cue.paste')).toHaveLength(1));
    const input = program.callsOf('cue.paste')[0]?.input as {
      cuelistId: string;
      insert: unknown[];
    };
    expect(input.cuelistId).toBe(program.cuelists[1]?.id);
    expect(input.insert).toHaveLength(1);
  });

  it('copies several selected cues in cuelist order', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(row('3'));
    await user.keyboard('{Control>}');
    await user.click(row('1'));
    await user.keyboard('{/Control}');
    await user.keyboard('{Control>}c{/Control}');
    await user.click(row('2'));
    await user.keyboard('{Control>}v{/Control}');
    await waitFor(() => expect(program.callsOf('cue.paste')).toHaveLength(1));
    const input = program.callsOf('cue.paste')[0]?.input as { insert: { name: string }[] };
    expect(input.insert.map((c) => c.name)).toEqual(['Intro', 'Close']);
  });

  it('cut deletes the cue in one command and the clipboard keeps it', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('2');
    await user.click(item('Cut'));
    await waitFor(() => expect(program.callsOf('cue.delete')).toHaveLength(1));
    expect(program.callsOf('cue.delete')[0]?.input).toEqual({ cueIds: [idOf(program, 0, 1)] });
    await openMenu('3');
    expect(item('Paste')).not.toHaveAttribute('aria-disabled');
  });

  it('Paste Special writes only the ticked parts onto the selected cue', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('3');
    await user.click(item('Copy'));
    await openMenu('1');
    await user.click(item('Paste Special…'));
    const dialog = await screen.findByRole('dialog', { name: 'Paste Special' });
    expect(dialog).toHaveTextContent('onto the selected cue');
    for (const name of [
      'Fade time',
      'Trigger, follow and wait',
      'Link',
      'Mark',
      'Mode (blocked or tracking)',
      'Name and notes',
      'Effects',
      'Intensity',
      'Color',
      'Position',
      'Beam',
    ]) {
      expect(within(dialog).getByRole('checkbox', { name })).toBeChecked();
    }
    await user.click(within(dialog).getByRole('button', { name: 'Select none' }));
    expect(within(dialog).getByRole('button', { name: 'Paste' })).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Fade time' }));
    await user.click(within(dialog).getByRole('button', { name: 'Paste' }));
    await waitFor(() => expect(program.callsOf('cue.paste')).toHaveLength(1));
    expect(program.callsOf('cue.paste')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
      update: [{ cueId: idOf(program, 0, 0), timing: { fadeSec: 3 } }],
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('Ctrl+Shift+V opens Paste Special and Ctrl+Z does not paste', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(row('1'));
    await user.keyboard('{Control>}c{/Control}');
    await user.keyboard('{Control>}z{/Control}');
    expect(program.callsOf('cue.paste')).toHaveLength(0);
    await user.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
    expect(await screen.findByRole('dialog', { name: 'Paste Special' })).toBeInTheDocument();
  });

  it('duplicates the selected cue right after it', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('2');
    await user.click(item('Duplicate cue'));
    await waitFor(() => expect(program.callsOf('cue.paste')).toHaveLength(1));
    const input = program.callsOf('cue.paste')[0]?.input as {
      afterCueId: string;
      insert: { name: string }[];
    };
    expect(input.afterCueId).toBe(idOf(program, 0, 1));
    expect(input.insert[0]?.name).toBe('Song');
  });

  it('inserts a cue before (after the previous cue, or at the start) and after', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('2');
    await user.click(item('Insert cue before'));
    await waitFor(() => expect(program.callsOf('cue.create')).toHaveLength(1));
    expect(program.callsOf('cue.create')[0]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
      afterCueId: idOf(program, 0, 0),
    });
    await openMenu('1');
    await user.click(item('Insert cue before'));
    await waitFor(() => expect(program.callsOf('cue.create')).toHaveLength(2));
    expect(program.callsOf('cue.create')[1]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
      atStart: true,
    });
    await openMenu('3');
    await user.click(item('Insert cue after'));
    await waitFor(() => expect(program.callsOf('cue.create')).toHaveLength(3));
    expect(program.callsOf('cue.create')[2]?.input).toEqual({
      cuelistId: program.cuelists[0]?.id,
      afterCueId: idOf(program, 0, 2),
    });
  });

  it('Delete in the menu asks first, like the Delete key', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('2');
    await user.click(item('Delete'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Delete 1 cue?');
    expect(program.callsOf('cue.delete')).toHaveLength(0);
  });

  it('is limited for an Operator: copy only, nothing that changes a cue', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('grid', { name: 'Cues' });
    await openMenu('1');
    expect(item('Copy')).not.toHaveAttribute('aria-disabled');
    // Edit… is there for every role (it opens the cue read only).
    expect(item('Edit…')).not.toHaveAttribute('aria-disabled');
    for (const name of [
      'Cut',
      'Paste',
      'Paste Special…',
      'Delete',
      'Insert cue before',
      'Insert cue after',
      'Duplicate cue',
    ]) {
      expect(item(name)).toHaveAttribute('aria-disabled', 'true');
    }
    await user.click(item('Cut'));
    await user.keyboard('{Control>}v{/Control}');
    expect(program.callsOf('cue.paste')).toHaveLength(0);
    expect(program.callsOf('cue.delete')).toHaveLength(0);
    expect(row('1')).toHaveAttribute('draggable', 'false');
  });

  it('is locked out while Show Lock is on', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.showLocked = true;
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await waitFor(() => expect(row('1')).toHaveAttribute('draggable', 'false'));
    await openMenu('1');
    expect(item('Cut')).toHaveAttribute('aria-disabled', 'true');
    expect(item('Duplicate cue')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    await user.click(row('1'));
    await user.keyboard('{Delete}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Reordering cues', () => {
  const dataTransfer = () => ({ setData: () => undefined, effectAllowed: '', dropEffect: '' });

  it('drops a cue between two others and numbers it between them (3 and 4 give 3.5)', async () => {
    const program = setup(['1', '2', '3', '4']);
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    expect(row('1')).toHaveAttribute('draggable', 'true');
    const dt = dataTransfer();
    fireEvent.dragStart(row('1'), { dataTransfer: dt });
    // The pointer is below the middle of cue 3: the drop goes after it.
    drag('dragOver', row('3'), dt, 'after');
    expect(row('3')).toHaveAttribute('data-drop', 'after');
    drag('drop', row('3'), dt, 'after');
    await waitFor(() => expect(program.callsOf('cue.move')).toHaveLength(1));
    expect(program.callsOf('cue.move')[0]?.input).toEqual({
      cueId: idOf(program, 0, 0),
      number: '3.5',
    });
    expect(program.callsOf('cue.renumber')).toHaveLength(0);
  });

  it('drops a cue above the first one with a number below it', async () => {
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dt = dataTransfer();
    fireEvent.dragStart(row('3'), { dataTransfer: dt });
    drag('dragOver', row('1'), dt, 'before');
    expect(row('1')).toHaveAttribute('data-drop', 'before');
    drag('drop', row('1'), dt, 'before');
    await waitFor(() => expect(program.callsOf('cue.move')).toHaveLength(1));
    expect(program.callsOf('cue.move')[0]?.input).toEqual({
      cueId: idOf(program, 0, 2),
      number: '0.5',
    });
  });

  it('does nothing when a cue is dropped where it already is or on itself', async () => {
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dt = dataTransfer();
    fireEvent.dragStart(row('2'), { dataTransfer: dt });
    drag('dragOver', row('1'), dt, 'after');
    drag('drop', row('1'), dt, 'after');
    fireEvent.dragEnd(row('2'), { dataTransfer: dt });
    fireEvent.dragStart(row('2'), { dataTransfer: dt });
    fireEvent.drop(row('2'), { dataTransfer: dt });
    expect(program.callsOf('cue.move')).toHaveLength(0);
    expect(row('2')).not.toHaveAttribute('data-dragging');
  });

  it('asks before renumbering when there is no room, then renumbers and moves', async () => {
    const user = userEvent.setup();
    const program = setup(['1', '5.1', '5.11', '9']);
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dt = dataTransfer();
    fireEvent.dragStart(row('9'), { dataTransfer: dt });
    drag('dragOver', row('5.1'), dt, 'after');
    drag('drop', row('5.1'), dt, 'after');
    const dialog = await screen.findByRole('dialog', { name: 'No room between these cues' });
    expect(dialog).toHaveTextContent('Renumber the cuelist');
    expect(program.callsOf('cue.move')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Renumber and move' }));
    await waitFor(() => expect(program.callsOf('cue.move')).toHaveLength(1));
    expect(program.callsOf('cue.renumber')).toHaveLength(1);
    expect(program.callsOf('cue.move')[0]?.input).toEqual({
      cueId: idOf(program, 0, 3),
      number: '2.5',
    });
  });

  it('Cancel on the no-room question changes nothing', async () => {
    const user = userEvent.setup();
    const program = setup(['1', '5.1', '5.11', '9']);
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dt = dataTransfer();
    fireEvent.dragStart(row('9'), { dataTransfer: dt });
    drag('dragOver', row('5.1'), dt, 'after');
    drag('drop', row('5.1'), dt, 'after');
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(program.callsOf('cue.renumber')).toHaveLength(0);
    expect(program.callsOf('cue.move')).toHaveLength(0);
  });

  it('Alt+Down moves the selected cue one place and Alt+Up moves it back', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(row('1'));
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    await waitFor(() => expect(program.callsOf('cue.move')).toHaveLength(1));
    expect(program.callsOf('cue.move')[0]?.input).toEqual({
      cueId: idOf(program, 0, 0),
      number: '2.5',
    });
    // The selection did not walk down the list with it.
    expect(program.callsOf('cue.move')).toHaveLength(1);
    await user.click(row('3'));
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await waitFor(() => expect(program.callsOf('cue.move')).toHaveLength(2));
    expect(program.callsOf('cue.move')[1]?.input).toEqual({
      cueId: idOf(program, 0, 2),
      number: '1.5',
    });
  });

  it('Alt+Up on the first cue and Alt+Down on the last do nothing', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(row('1'));
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    await user.click(row('3'));
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(program.callsOf('cue.move')).toHaveLength(0);
  });

  it('does not reorder for an Operator', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<CuePanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(row('1'));
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(program.callsOf('cue.move')).toHaveLength(0);
  });
});

describe('Cue strip (horizontal layout)', () => {
  async function openStrip(program: FakeProgram) {
    const user = userEvent.setup();
    renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(screen.getByRole('button', { name: /Horizontal/ }));
    await screen.findByRole('listbox', { name: /cues/i });
    return user;
  }
  const card = (number: string) => {
    const found = document.querySelector<HTMLElement>(`[role="option"][data-number="${number}"]`);
    if (!found) throw new Error(`no card for cue ${number}`);
    return found;
  };

  it('has the same context menu on a card', async () => {
    const program = setup();
    const user = await openStrip(program);
    fireEvent.contextMenu(card('2'), { clientX: 30, clientY: 30 });
    await screen.findByRole('menu', { name: 'Cue actions' });
    await user.click(item('Duplicate cue'));
    await waitFor(() => expect(program.callsOf('cue.paste')).toHaveLength(1));
    expect((program.callsOf('cue.paste')[0]?.input as { afterCueId: string }).afterCueId).toBe(
      idOf(program, 0, 1),
    );
  });

  it('drops a card between its neighbours along the strip', async () => {
    const program = setup(['1', '2', '3', '4']);
    await openStrip(program);
    const dt = { setData: () => undefined, effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(card('4'), { dataTransfer: dt });
    drag('dragOver', card('1'), dt, 'after');
    expect(card('1')).toHaveAttribute('data-drop', 'after');
    drag('drop', card('1'), dt, 'after');
    await waitFor(() => expect(program.callsOf('cue.move')).toHaveLength(1));
    expect(program.callsOf('cue.move')[0]?.input).toEqual({
      cueId: idOf(program, 0, 3),
      number: '1.5',
    });
  });

  it('Alt+Right moves the selected card one place', async () => {
    const program = setup();
    const user = await openStrip(program);
    await user.click(card('1'));
    await user.keyboard('{Alt>}{ArrowRight}{/Alt}');
    await waitFor(() => expect(program.callsOf('cue.move')).toHaveLength(1));
    expect(program.callsOf('cue.move')[0]?.input).toEqual({
      cueId: idOf(program, 0, 0),
      number: '2.5',
    });
  });
});
