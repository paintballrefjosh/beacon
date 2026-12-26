import type { CueRecord, CuelistWithCues, EffectInstance } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cuelistTabsPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueClipboard } from '../src/state/cue-clipboard.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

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
    ).toEqual(['General', 'Timing', 'Contents', 'Effects', 'Macros']);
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

const profile = makeProfile();
const front = [1, 2].map((number) =>
  makeFixture(profile, {
    number,
    name: `Front ${number}`,
    universe: 1,
    address: number * 10,
    modeIndex: 1,
  }),
);
const raw = (value: number) => ({ kind: 'raw' as const, value });
const effect = (fixtureId: string) =>
  ({
    id: crypto.randomUUID(),
    name: 'Pulse',
    targets: { fixtureIds: [fixtureId] },
    kind: 'waveform',
    attributes: ['Dimmer'],
    waveform: 'sine',
    rate: { mode: 'hz', hz: 1 },
    size: 0.5,
  }) as unknown as EffectInstance;

describe('Cue Edit dialog: staged Contents and Effects', () => {
  const [one, two] = front as [(typeof front)[number], (typeof front)[number]];

  function staged() {
    const program = new FakeProgram();
    program.rig.profiles = [profile];
    program.rig.fixtures = front;
    const own = effect(one.id);
    program.cuelists = [
      makeCuelist(1, 'Worship Set', (id) => [
        makeCue(id, '1', { name: 'Intro', values: { [two.id]: { ColorAdd_G: raw(0.6) } } }),
        makeCue(id, '2', {
          name: 'Song',
          mode: 'tracking',
          values: { [one.id]: { Dimmer: raw(0.25), ColorAdd_R: raw(1) } },
          effects: [own],
        }),
      ]),
    ];
    return { program, own, cue: () => program.cuelists[0]?.cues[1] as CueRecord };
  }

  async function open(program: FakeProgram, tab = 'Contents') {
    const ui = renderProgram(<CuePanel {...panelProps} />, { program });
    await screen.findByRole('grid', { name: 'Cues' });
    const dialog = await openEdit('2');
    await userEvent.setup().click(within(dialog).getByRole('tab', { name: new RegExp(tab) }));
    /** Somebody else changes the saved cue. */
    const elsewhere = async (change: (cue: CueRecord) => CueRecord) => {
      const list = program.cuelists[0] as CuelistWithCues;
      list.cues = list.cues.map((c, i) => (i === 1 ? change(c) : c));
      await act(() => ui.queryClient.invalidateQueries());
    };
    return { dialog, elsewhere };
  }

  const valueRow = (fixture: number, attribute: string) =>
    document.querySelector<HTMLElement>(
      `[role="rowgroup"][data-fixture="${fixture}"] [role="row"][data-attribute="${attribute}"]`,
    );

  async function type(dialog: HTMLElement, value: string) {
    const user = userEvent.setup();
    await user.dblClick(
      await within(dialog).findByRole('button', { name: 'Edit value of 1 Front 1 Dimmer' }),
    );
    const input = await within(dialog).findByRole('textbox', { name: 'Edit 1 Front 1 Dimmer' });
    await user.clear(input);
    await user.type(input, `${value}{Enter}`);
  }

  const button = (dialog: HTMLElement, name: string | RegExp) =>
    within(dialog).getByRole('button', { name });

  it('shows value edits at once but sends nothing; Cancel throws them away', async () => {
    const user = userEvent.setup();
    const { program } = staged();
    const { dialog } = await open(program);
    expect(button(dialog, 'Apply')).toBeDisabled();
    await type(dialog, '75');
    expect(valueRow(1, 'Dimmer')).toHaveTextContent('75%');
    expect(dialog).toHaveTextContent('Unsaved changes');
    expect(button(dialog, 'Apply')).toBeEnabled();
    await user.click(button(dialog, 'Cancel'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('saves every tab as one cue.update', async () => {
    const user = userEvent.setup();
    const { program, own, cue } = staged();
    const { dialog } = await open(program);
    await type(dialog, '75');
    await user.click(button(dialog, /Remove .*ColorAdd_R/));
    expect(valueRow(1, 'ColorAdd_R')?.getAttribute('data-state')).not.toBe('recorded');
    await user.click(within(dialog).getByRole('tab', { name: /Effects/ }));
    await user.click(button(dialog, /^Remove/));
    expect(dialog).toHaveTextContent('does not run or stop any effects');
    await user.click(within(dialog).getByRole('tab', { name: 'General' }));
    await user.type(within(dialog).getByLabelText('Name', { exact: true }), ' 2');
    expect(program.callsOf('cue.update')).toHaveLength(0);
    await user.click(button(dialog, 'OK'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(program.callsOf('cue.update')).toHaveLength(1);
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: cue().id,
      name: 'Song 2',
      valuesPatch: {
        set: { [one.id]: { Dimmer: raw(0.75) } },
        remove: [{ fixtureId: one.id, attribute: 'ColorAdd_R' }],
      },
      effectsPatch: { remove: [own.id] },
    });
  });

  it('shows carried values from the staged cue', async () => {
    const user = userEvent.setup();
    const { program } = staged();
    const { dialog } = await open(program);
    // Fixture 2 is carried from cue 1; fixture 1's value is the cue's own.
    await waitFor(() => expect(valueRow(2, 'ColorAdd_G')).not.toBeNull());
    expect(valueRow(2, 'ColorAdd_G')).toHaveAttribute('data-state', 'tracked');
    expect(valueRow(1, 'Dimmer')).toHaveAttribute('data-state', 'recorded');
    await user.click(button(dialog, /Remove .*Dimmer/));
    expect(valueRow(1, 'Dimmer')?.getAttribute('data-state')).not.toBe('recorded');
    // Without carried values only what the staged cue sets is listed.
    await user.click(button(dialog, /^Show carried values/));
    expect(valueRow(2, 'ColorAdd_G')).toBeNull();
    expect(valueRow(1, 'Dimmer')).toBeNull();
    expect(valueRow(1, 'ColorAdd_R')).toHaveAttribute('data-state', 'recorded');
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('follows changes made elsewhere and writes only what was touched', async () => {
    const user = userEvent.setup();
    const { program, cue } = staged();
    const { dialog, elsewhere } = await open(program);
    await type(dialog, '75');
    await elsewhere((c) => ({
      ...c,
      name: 'Renamed',
      values: { [one.id]: { Dimmer: raw(0.25), ColorAdd_R: raw(0.5) } },
    }));
    await waitFor(() => expect(valueRow(1, 'ColorAdd_R')).toHaveTextContent('50%'));
    expect(valueRow(1, 'Dimmer')).toHaveTextContent('75%');
    expect(within(dialog).queryByTestId('cue-edit-conflict')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('tab', { name: 'General' }));
    expect(within(dialog).getByLabelText('Name', { exact: true })).toHaveValue('Renamed');
    await user.click(button(dialog, 'OK'));
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: cue().id,
      valuesPatch: { set: { [one.id]: { Dimmer: raw(0.75) } } },
    });
  });

  it('says so when somebody else changed a setting that was also edited here', async () => {
    const user = userEvent.setup();
    const { program } = staged();
    const { dialog, elsewhere } = await open(program, 'General');
    await user.type(within(dialog).getByLabelText('Name', { exact: true }), '!');
    await user.click(within(dialog).getByRole('tab', { name: /Contents/ }));
    await type(dialog, '75');
    await elsewhere((c) => ({
      ...c,
      name: 'Theirs',
      values: { [one.id]: { Dimmer: raw(0.1) } },
    }));
    expect(await within(dialog).findByTestId('cue-edit-conflict')).toHaveTextContent(
      'changed 2 of the settings you edited',
    );
    expect(valueRow(1, 'Dimmer')).toHaveTextContent('75%');
  });

  it('asks before Esc discards changes; Esc in a value cell only ends that edit', async () => {
    const user = userEvent.setup();
    const { program } = staged();
    const { dialog } = await open(program);
    await type(dialog, '75');
    await user.dblClick(button(dialog, 'Edit value of 1 Front 1 Dimmer'));
    await within(dialog).findByRole('textbox', { name: 'Edit 1 Front 1 Dimmer' });
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(within(dialog).queryByRole('textbox', { name: /^Edit 1/ })).not.toBeInTheDocument(),
    );
    expect(screen.queryByText('Discard unsaved changes?')).not.toBeInTheDocument();

    await user.keyboard('{Escape}');
    const ask = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await user.click(within(ask).getByRole('button', { name: 'Cancel' }));
    expect(valueRow(1, 'Dimmer')).toHaveTextContent('75%');

    await user.keyboard('{Escape}');
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('keeps staged changes but cannot save them once Show Lock comes on', async () => {
    const { program } = staged();
    const { dialog, elsewhere } = await open(program);
    await type(dialog, '75');
    program.showLocked = true;
    await elsewhere((c) => c);
    await waitFor(() => expect(button(dialog, 'OK')).toBeDisabled());
    expect(button(dialog, 'Apply')).toBeDisabled();
    expect(button(dialog, 'Cancel')).toBeEnabled();
    expect(dialog).toHaveTextContent('your changes cannot be saved');
    expect(valueRow(1, 'Dimmer')).toHaveTextContent('75%');
  });

  it('closes when the cue is deleted elsewhere', async () => {
    const { program } = staged();
    const { dialog, elsewhere } = await open(program);
    await type(dialog, '75');
    await elsewhere((c) => ({ ...c, id: crypto.randomUUID() as CueRecord['id'] }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });
});
