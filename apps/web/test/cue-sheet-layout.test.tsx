import { SLOW_CLICK_MS } from '../src/panels/cue-strip.js';
import type { CuelistWithCues } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PanelOpenerContext } from '../src/panels/open-panel.js';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const CueSheetPanel = cueSheetPanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  const worship = makeCuelist(1, 'Worship Set', (id) => [
    makeCue(id, '1', {
      name: 'Intro',
      timing: { fadeSec: 3 },
    }),
    makeCue(id, '2', { name: 'Song', mode: 'tracking' }),
    makeCue(id, '3', { name: 'Outro', trigger: { kind: 'follow', waitSec: 4 } }),
  ]);
  program.cuelists = [worship];
  return { program, worship };
}

/** A `playback` WS event for the cuelist, as the server sends it. */
function event(
  list: CuelistWithCues,
  cueIndex: number | null,
  extra: Record<string, unknown> = {},
) {
  const cue = cueIndex === null ? undefined : list.cues[cueIndex];
  const next = list.cues[(cueIndex ?? -1) + 1];
  return {
    cuelistId: list.id,
    activeCue: cue?.number ?? null,
    progress: 1,
    activeCueId: cue?.id ?? null,
    activeCueName: cue?.name ?? null,
    nextCue: next?.number ?? null,
    master: 1,
    releasing: false,
    pendingTriggerSec: null,
    programVersion: 1,
    ...extra,
  };
}

const row = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-number="${number}"]`);
  if (!found) throw new Error(`no row for cue ${number}`);
  return found;
};
const card = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="option"][data-number="${number}"]`);
  if (!found) throw new Error(`no card for cue ${number}`);
  return found;
};
const cellOf = (number: string, col: string) => {
  const found = row(number).querySelector<HTMLElement>(`[data-col="${col}"]`);
  if (!found) throw new Error(`no ${col} cell for cue ${number}`);
  return found;
};
const amountOf = (element: HTMLElement) =>
  within(element).getByTestId('cue-fill').getAttribute('data-amount');

beforeEach(() => {
  cueFocus.clear();
  window.localStorage.clear();
});

describe('editing needs a double-click', () => {
  it('a single click only selects, even on the selected row', async () => {
    const user = userEvent.setup();
    const program = setup().program;
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(cellOf('1', 'name'));
    expect(row('1')).toHaveAttribute('aria-selected', 'true');
    // The old behaviour: a second click on the selected row opened the editor.
    await user.click(cellOf('1', 'name'));
    await user.click(cellOf('1', 'fade'));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('Enter and F2 edit the cell that was clicked last', async () => {
    const user = userEvent.setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(cellOf('1', 'fade'));
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('textbox', { name: 'Edit Fade of cue 1' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
    await user.keyboard('{F2}');
    expect(await screen.findByRole('textbox', { name: 'Edit Fade of cue 1' })).toBeInTheDocument();
  });

  it('Enter edits the name when the clicked cell cannot be edited', async () => {
    const user = userEvent.setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    // Cue 1 is a GO cue: its wait time has nothing to edit.
    await user.click(cellOf('1', 'wait'));
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('textbox', { name: 'Edit Name of cue 1' })).toBeInTheDocument();
  });
});

describe('layout toggle', () => {
  it('starts vertical and switches to the horizontal strip and back', async () => {
    const user = userEvent.setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    const vertical = screen.getByRole('button', { name: 'Vertical' });
    const horizontal = screen.getByRole('button', { name: 'Horizontal' });
    expect(vertical).toHaveAttribute('aria-pressed', 'true');
    expect(horizontal).toHaveAttribute('aria-pressed', 'false');

    await user.click(horizontal);
    expect(await screen.findByRole('listbox', { name: 'Cues, left to right' })).toBeInTheDocument();
    expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    expect(horizontal).toHaveAttribute('aria-pressed', 'true');
    const first = card('1');
    expect(first).toHaveTextContent('Intro');
    expect(first).toHaveTextContent('Fade');
    expect(first).toHaveTextContent('3 s');
    expect(first).not.toHaveTextContent('Delay');
    expect(card('3')).toHaveTextContent(/Follow\s*4 s/);
    // A blocked cue says Block on its top row; a tracking one says nothing.
    expect(card('1')).toHaveTextContent('Block');
    expect(card('2')).not.toHaveTextContent('Block');

    await user.click(vertical);
    expect(await screen.findByRole('grid', { name: 'Cues' })).toBeInTheDocument();
  });

  it('remembers the choice, in the panel parameters and in local storage', async () => {
    const user = userEvent.setup();
    const updateParameters = vi.fn();
    const props = { api: { updateParameters }, params: {} } as unknown as PanelProps;
    const first = renderProgram(<CueSheetPanel {...props} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(screen.getByRole('button', { name: 'Horizontal' }));
    expect(updateParameters).toHaveBeenCalledWith(
      expect.objectContaining({ layout: 'horizontal' }),
    );
    expect(window.localStorage.getItem('beacon.cueSheet.layout')).toBe('horizontal');
    first.unmount();

    // A new panel without parameters picks the stored choice up...
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    expect(await screen.findByRole('listbox', { name: 'Cues, left to right' })).toBeInTheDocument();
  });

  it('prefers the panel parameters over local storage', async () => {
    window.localStorage.setItem('beacon.cueSheet.layout', 'horizontal');
    const props = { params: { layout: 'vertical' } } as unknown as PanelProps;
    renderProgram(<CueSheetPanel {...props} />, { program: setup().program });
    expect(await screen.findByRole('grid', { name: 'Cues' })).toBeInTheDocument();
  });

  it('works when storage is blocked', async () => {
    const user = userEvent.setup();
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    try {
      renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
      await screen.findByRole('grid', { name: 'Cues' });
      await user.click(screen.getByRole('button', { name: 'Horizontal' }));
      expect(await screen.findByRole('listbox')).toBeInTheDocument();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('horizontal layout', () => {
  async function horizontal(program: FakeProgram, opener?: (id: string) => void) {
    window.localStorage.setItem('beacon.cueSheet.layout', 'horizontal');
    const ui = <CueSheetPanel {...panelProps} />;
    const result = renderProgram(
      opener ? <PanelOpenerContext.Provider value={opener}>{ui}</PanelOpenerContext.Provider> : ui,
      { program },
    );
    await screen.findByRole('listbox', { name: 'Cues, left to right' });
    return result;
  }

  it('selects on click, moves with the arrow keys and opens the Edit dialog on double-click', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    const opener = vi.fn();
    await horizontal(program, opener);
    await user.click(card('2'));
    expect(card('2')).toHaveAttribute('aria-selected', 'true');
    expect(cueFocus.get().cueId).toBe(program.cuelists[0]?.cues[1]?.id);
    await user.keyboard('{ArrowRight}');
    expect(card('3')).toHaveAttribute('aria-selected', 'true');
    expect(card('2')).toHaveAttribute('aria-selected', 'false');
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(card('1')).toHaveAttribute('aria-selected', 'true');
    expect(opener).not.toHaveBeenCalled();

    await user.dblClick(card('3'));
    const dialog = await screen.findByRole('dialog', { name: /^Edit cue 3/ });
    expect(card('3')).toHaveAttribute('aria-selected', 'true');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // The strip has the keyboard again, and Enter on the selected card opens the dialog too.
    await waitFor(() => expect(screen.getByRole('listbox')).toHaveFocus());
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: /^Edit cue 3/ })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).not.toHaveBeenCalled();

    // The Cue Editor panel is one menu item away.
    fireEvent.contextMenu(card('2'), { clientX: 20, clientY: 20 });
    const menu = await screen.findByRole('menu', { name: 'Cue actions' });
    await user.click(within(menu).getByRole('menuitem', { name: 'Open in Cue Editor' }));
    expect(opener).toHaveBeenCalledWith('cueEditor');
    expect(cueFocus.get().cueId).toBe(program.cuelists[0]?.cues[1]?.id);
  });

  it('opens it read only on double-click for a role that cannot edit', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    window.localStorage.setItem('beacon.cueSheet.layout', 'horizontal');
    renderProgram(<CueSheetPanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('listbox', { name: 'Cues, left to right' });
    await user.dblClick(card('1'));
    const dialog = await screen.findByRole('dialog', { name: /^Edit cue 1/ });
    expect(within(dialog).queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('Name', { exact: true })).toBeDisabled();
  });

  it('puts the cue name beside the number and draws no fade graphic', async () => {
    const { program } = setup();
    await horizontal(program);
    const head = card('1').firstElementChild as HTMLElement;
    expect(head).toHaveTextContent(/^1/);
    expect(within(card('1')).queryByTestId('cue-shape')).toBeNull();
    expect(within(card('1')).getByText('3 s')).toBeInTheDocument();
  });

  it('marks the running and the next cue and follows playback', async () => {
    const { program, worship } = setup();
    const { socket } = await horizontal(program);
    act(() => socket.emit('playback', event(worship, 1, { progress: 0.4 })));
    await waitFor(() => expect(card('2')).toHaveAttribute('data-live', 'true'));
    expect(card('2')).toHaveAttribute('aria-current', 'true');
    expect(card('2')).toHaveAttribute('data-fading', 'true');
    expect(card('3')).toHaveAttribute('data-next', 'true');
    expect(card('3')).toHaveTextContent('Next');
    expect(card('2')).toHaveTextContent('Live');
    expect(card('1')).not.toHaveAttribute('data-live');
    expect(amountOf(card('2'))).toBe('0.400');
  });

  it('scrolls the running card into view', async () => {
    const { program, worship } = setup();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { socket } = await horizontal(program);
    act(() => socket.emit('playback', event(worship, 2)));
    await waitFor(() => expect(scroll).toHaveBeenCalled());
    const target = scroll.mock.contexts.at(-1) as HTMLElement;
    expect(target.getAttribute('data-number')).toBe('3');
    expect(scroll.mock.calls.at(-1)?.[0]).toMatchObject({ inline: 'center' });
  });

  it('shows the release as a draining bar on the card', async () => {
    const { program, worship } = setup();
    const { socket } = await horizontal(program);
    act(() => socket.emit('playback', event(worship, 0)));
    await waitFor(() => expect(card('1')).toHaveAttribute('data-live', 'true'));
    act(() => socket.emit('playback', event(worship, null, { releasing: true, progress: 0.25 })));
    await waitFor(() => expect(card('1')).toHaveAttribute('data-releasing', 'true'));
    expect(within(card('1')).getByTestId('cue-fill')).toHaveAttribute('data-kind', 'out');
    expect(amountOf(card('1'))).toBe('0.750');
    expect(card('1')).not.toHaveAttribute('data-live');
  });
});

describe('transition progress in the table', () => {
  it('fills the running row over the fade and snaps to full for a zero-time cue', async () => {
    const { program, worship } = setup();
    const { socket } = renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => socket.emit('playback', event(worship, 1, { progress: 0 })));
    await waitFor(() => expect(row('2')).toHaveAttribute('data-live', 'true'));
    expect(amountOf(row('2'))).toBe('0.000');
    expect(within(row('2')).getByTestId('cue-fill')).toHaveAttribute('data-kind', 'in');
    act(() => socket.emit('playback', event(worship, 1, { progress: 0.5 })));
    await waitFor(() => expect(amountOf(row('2'))).toBe('0.500'));
    expect(row('2')).toHaveAttribute('data-fading', 'true');
    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(() => expect(amountOf(row('2'))).toBe('1.000'));
    expect(row('2')).not.toHaveAttribute('data-fading');
    // A zero-time cue reports progress 1 from the start: full at once.
    act(() => socket.emit('playback', event(worship, 2)));
    await waitFor(() => expect(row('3')).toHaveAttribute('data-live', 'true'));
    expect(amountOf(row('3'))).toBe('1.000');
    // The cue before it stays solid green (every cue before the running one is played).
    expect(amountOf(row('2'))).toBe('1.000');
    expect(row('2')).toHaveAttribute('data-done', 'true');
  });

  it('drains the bar of the cue that is released', async () => {
    const { program, worship } = setup();
    const { socket } = renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(() => expect(row('2')).toHaveAttribute('data-live', 'true'));
    act(() => socket.emit('playback', event(worship, null, { releasing: true, progress: 0.1 })));
    await waitFor(() => expect(row('2')).toHaveAttribute('data-releasing', 'true'));
    expect(amountOf(row('2'))).toBe('0.900');
    act(() => socket.emit('playback', event(worship, null, { releasing: true, progress: 0.8 })));
    await waitFor(() => expect(amountOf(row('2'))).toBe('0.200'));
    // The release is over: no bar left.
    act(() => socket.emit('playback', event(worship, null)));
    await waitFor(() => expect(row('2')).not.toHaveAttribute('data-releasing'));
    expect(within(row('2')).queryByTestId('cue-fill')).not.toBeInTheDocument();
  });

  it('a selected running row is both selected and live', async () => {
    const user = userEvent.setup();
    const { program, worship } = setup();
    const { socket } = renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(() => expect(row('2')).toHaveAttribute('data-live', 'true'));
    await user.click(cellOf('2', 'number'));
    expect(row('2')).toHaveAttribute('aria-selected', 'true');
    expect(row('2')).toHaveAttribute('data-live', 'true');
  });
});

describe('column help', () => {
  const headers = () => screen.getAllByRole('columnheader');

  it('every column header has a help button', async () => {
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    expect(headers().length).toBeGreaterThanOrEqual(10);
    for (const header of headers()) {
      expect(within(header).getByRole('button')).toBeInTheDocument();
    }
  });

  it('explains In, Out and the delays on hover', async () => {
    const user = userEvent.setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    const expectations: [string, RegExp][] = [
      ['Fade', /all the lights take to change/],
      ['Trigger', /Follow: by itself/],
      ['M', /move in black/i],
      ['Mode', /Blocked: .* Tracking:/],
    ];
    for (const [name, text] of expectations) {
      const button = within(screen.getByRole('columnheader', { name })).getByRole('button');
      await user.hover(button);
      const tip = await screen.findByRole('tooltip');
      expect(tip).toHaveTextContent(text);
      expect(button).toHaveAccessibleDescription(tip.textContent ?? '');
      await user.unhover(button);
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    }
  });

  it('opens on keyboard focus and closes with Escape', async () => {
    const user = userEvent.setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    const button = within(screen.getByRole('columnheader', { name: 'Fade' })).getByRole('button');
    act(() => button.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Fade');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
  });

  it('opens on a tap or click, stays open, and closes on the next click or a click elsewhere', async () => {
    const user = userEvent.setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    const button = within(screen.getByRole('columnheader', { name: 'Fade' })).getByRole('button');
    await user.click(button);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(/fade together/);
    // Moving the pointer away does not close a tooltip that was clicked open.
    await user.unhover(button);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    await user.click(button);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());

    await user.click(button);
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /Worship/ }));
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
  });

  it('does not select or edit anything when a header is clicked', async () => {
    const user = userEvent.setup();
    renderProgram(<CueSheetPanel {...panelProps} />, { program: setup().program });
    await screen.findByRole('grid', { name: 'Cues' });
    await user.click(
      within(screen.getByRole('columnheader', { name: 'Fade' })).getByRole('button'),
    );
    // Only the first cue is selected (the tab's default), nothing else is.
    expect(screen.getByText('3 cues, 1 selected')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
});

describe('the selection follows playback', () => {
  function fourCues() {
    const program = new FakeProgram();
    const list = makeCuelist(1, 'Worship Set', (id) =>
      ['1', '2', '3', '4'].map((n) => makeCue(id, n, { name: `Cue ${n}` })),
    );
    program.cuelists = [list];
    return { program, list };
  }

  it('moves with GO from the running cue; a later cue waits until it runs', async () => {
    const user = userEvent.setup();
    const { program, list } = fourCues();
    const { socket } = renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    const selected = () =>
      [...document.querySelectorAll('[role="row"][aria-selected="true"]')].map((r) =>
        r.getAttribute('data-number'),
      );

    // Cue 1 is selected and running: GO moves the selection along.
    await user.click(cellOf('1', 'name'));
    act(() => socket.emit('playback', event(list, 0)));
    await waitFor(() => expect(row('1')).toHaveAttribute('data-live', 'true'));
    act(() => socket.emit('playback', event(list, 1)));
    await waitFor(() => expect(selected()).toEqual(['2']));

    // Cue 4 selected while 2 runs: GO to 3 leaves it; once 4 runs it follows again.
    await user.click(cellOf('4', 'name'));
    act(() => socket.emit('playback', event(list, 2)));
    await waitFor(() => expect(row('3')).toHaveAttribute('data-live', 'true'));
    expect(selected()).toEqual(['4']);
    act(() => socket.emit('playback', event(list, 3)));
    await waitFor(() => expect(row('4')).toHaveAttribute('data-live', 'true'));
    expect(selected()).toEqual(['4']);
    act(() => socket.emit('playback', event(list, 0)));
    await waitFor(() => expect(selected()).toEqual(['1']));

    // Clicking another cue stops the following.
    await user.click(cellOf('3', 'name'));
    act(() => socket.emit('playback', event(list, 1)));
    await waitFor(() => expect(row('2')).toHaveAttribute('data-live', 'true'));
    expect(selected()).toEqual(['3']);
  });
});

describe('strip cards: top row and editing in place', () => {
  async function horizontal(program: FakeProgram) {
    window.localStorage.setItem('beacon.cueSheet.layout', 'horizontal');
    renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await screen.findByRole('listbox', { name: 'Cues, left to right' });
  }
  const fieldOf = (number: string, name: string) => {
    const found = card(number).querySelector<HTMLElement>(`[data-field="${name}"]`);
    if (!found) throw new Error(`no ${name} on cue ${number}`);
    return found;
  };

  it('shows the number, Block and M on the top row, the name below, and no FX tags', async () => {
    const program = new FakeProgram();
    program.cuelists = [
      makeCuelist(1, 'Set', (id) => [
        makeCue(id, '1', { name: 'Intro', markEnabled: true }),
        makeCue(id, '2', { name: 'Song', mode: 'tracking', markEnabled: false }),
      ]),
    ];
    await horizontal(program);
    const head = card('1').firstElementChild as HTMLElement;
    expect(head).toHaveTextContent(/^1\s*Block\s*M$/);
    expect(head.nextElementSibling).toHaveTextContent(/^Intro$/);
    expect(card('2').firstElementChild).not.toHaveTextContent(/Block|M$/);
    expect(card('1')).not.toHaveTextContent('FX');
  });

  it('puts the trigger on its own line after the fade, with its time when it has one', async () => {
    const { program } = setup();
    await horizontal(program);
    const lines = (number: string) =>
      [...card(number).querySelectorAll('dl > div')].map((line) => line.textContent);
    expect(lines('1')).toEqual(['Fade3 s', 'Go']);
    expect(lines('3')).toEqual([expect.stringMatching(/^Fade/), 'Follow4 s']);
    expect(card('1').querySelectorAll('dl > div')[1]?.querySelector('dd')).toBeNull();
  });

  it('edits the name on a slow second click of the selected card, and saves on Enter', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    await horizontal(program);
    await user.click(card('1'));
    expect(card('1')).toHaveAttribute('aria-selected', 'true');
    await user.click(fieldOf('1', 'name'));
    const input = await screen.findByRole('textbox', { name: 'Edit Name of cue 1' });
    expect(input).toHaveValue('Intro');
    await user.clear(input);
    await user.type(input, 'Opener{Enter}');
    await waitFor(() =>
      expect(program.callsOf('cue.update').map((c) => c.input)).toContainEqual(
        expect.objectContaining({ name: 'Opener' }),
      ),
    );
  });

  it('saves the fade time when the field loses focus', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    await horizontal(program);
    await user.click(card('1'));
    await user.click(fieldOf('1', 'fade'));
    const input = await screen.findByRole('textbox', { name: 'Edit Fade of cue 1' });
    await user.clear(input);
    await user.type(input, '5');
    await user.click(card('2'));
    await waitFor(() =>
      expect(program.callsOf('cue.setTiming').map((c) => c.input)).toContainEqual(
        expect.objectContaining({ timing: { fadeSec: 5 } }),
      ),
    );
  });

  it('clicking another field while editing only saves and leaves the cue selected', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    await horizontal(program);
    await user.click(card('3'));
    await user.click(fieldOf('3', 'fade'));
    const fade = await screen.findByRole('textbox', { name: 'Edit Fade of cue 3' });
    await user.clear(fade);
    await user.type(fade, '6');
    // Click the follow time: the fade is saved, and the follow time does not start editing.
    await user.click(fieldOf('3', 'wait'));
    await waitFor(() =>
      expect(program.callsOf('cue.setTiming').map((c) => c.input)).toContainEqual(
        expect.objectContaining({ timing: { fadeSec: 6 } }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, SLOW_CLICK_MS + 200));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(card('3')).toHaveAttribute('aria-selected', 'true');
    // The next slow click edits again.
    await user.click(fieldOf('3', 'wait'));
    expect(await screen.findByRole('textbox', { name: 'Edit Time of cue 3' })).toBeInTheDocument();
  });

  it('edits the number and the follow time too', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    await horizontal(program);
    await user.click(card('3'));
    await user.click(fieldOf('3', 'wait'));
    const wait = await screen.findByRole('textbox', { name: 'Edit Time of cue 3' });
    await user.clear(wait);
    await user.type(wait, '2{Enter}');
    await waitFor(() =>
      expect(program.callsOf('cue.setTiming').map((c) => c.input)).toContainEqual(
        expect.objectContaining({ trigger: { kind: 'follow', waitSec: 2 } }),
      ),
    );
    await user.click(fieldOf('3', 'number'));
    const number = await screen.findByRole('textbox', { name: 'Edit Cue of cue 3' });
    await user.clear(number);
    await user.type(number, '7{Enter}');
    await waitFor(() =>
      expect(program.callsOf('cue.move').map((c) => c.input)).toContainEqual(
        expect.objectContaining({ number: '7' }),
      ),
    );
  });

  it('does not edit on the first click, nor on a double-click (that opens the dialog)', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    await horizontal(program);
    // The first click only selects.
    await user.click(fieldOf('2', 'name'));
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(screen.queryByRole('textbox')).toBeNull();
    // A double-click on the selected card opens its settings instead.
    await user.dblClick(fieldOf('2', 'name'));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(screen.queryByRole('textbox', { name: /^Edit Name/ })).toBeNull();
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('is read only for an Operator', async () => {
    const user = userEvent.setup();
    const program = setup().program;
    window.localStorage.setItem('beacon.cueSheet.layout', 'horizontal');
    renderProgram(<CueSheetPanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('listbox', { name: 'Cues, left to right' });
    await user.click(card('1'));
    await user.click(fieldOf('1', 'name'));
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
