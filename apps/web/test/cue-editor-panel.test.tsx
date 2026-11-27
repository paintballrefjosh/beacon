import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cueEditorPanel } from '../src/panels/cue-editor.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { fixtureSelection } from '../src/state/selection.js';
import { resetShowCarried } from '../src/state/show-carried.js';
import { FakeProgram, makeCue, makeCuelist, makePreset, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const CueEditorPanel = cueEditorPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile();
const mk = (number: number, name: string) =>
  makeFixture(profile, { number, name, universe: 1, address: number * 10, modeIndex: 1 });
const a = mk(1, 'Front 1');
const b = mk(2, 'Front 2');
const c = mk(3, 'Front 3');
const raw = (value: number) => ({ kind: 'raw' as const, value });

function setup() {
  const program = new FakeProgram();
  program.rig.profiles = [profile];
  program.rig.fixtures = [a, b, c];
  const warm = makePreset('Color', 1, 'Warm white');
  program.presets = [warm];
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [
      makeCue(id, '1', {
        name: 'Intro',
        values: {
          [a.id]: { Dimmer: raw(1), ColorAdd_R: raw(1), ColorAdd_G: raw(0.6) },
          [b.id]: { Dimmer: raw(0.5), ColorAdd_R: { kind: 'preset', presetId: warm.id } },
        },
      }),
      makeCue(id, '2', {
        name: 'Song',
        mode: 'tracking',
        values: {
          [a.id]: { Dimmer: raw(0.25), Shutter1Strobe: { kind: 'capability', id: 'strobe' } },
        },
      }),
      makeCue(id, '3', { mode: 'blocked', values: { [c.id]: { Dimmer: raw(1) } } }),
    ]),
  ];
  const [cue1, cue2, cue3] = program.cuelists[0]?.cues ?? [];
  return { program, cue1, cue2, cue3, warm };
}

const attributeRow = (fixture: number, attribute: string) => {
  const found = document.querySelector<HTMLElement>(
    `[role="rowgroup"][data-fixture="${fixture}"] [role="row"][data-attribute="${attribute}"]`,
  );
  if (!found) throw new Error(`no row for fixture ${fixture} ${attribute}`);
  return found;
};

beforeEach(() => {
  cueFocus.clear();
  fixtureSelection.clear();
  globalThis.localStorage.clear();
  resetShowCarried();
});

describe('Cue Editor panel', () => {
  it('asks for a cue to be selected first', async () => {
    const { program } = setup();
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    expect(await screen.findByText(/Select a cue in the Cue Sheet/)).toBeInTheDocument();
  });

  it('shows what a tracking cue records, tracks and releases, color-coded by state', async () => {
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    expect(
      await screen.findByRole('heading', { name: 'Cue 2 Song in Worship Set (Tracking)' }),
    ).toBeInTheDocument();

    // Recorded in this cue.
    expect(attributeRow(1, 'Dimmer')).toHaveAttribute('data-state', 'recorded');
    expect(attributeRow(1, 'Dimmer')).toHaveTextContent('25%');
    expect(attributeRow(1, 'Dimmer')).toHaveTextContent('Recorded here');
    // Tracked from cue 1.
    expect(attributeRow(1, 'ColorAdd_R')).toHaveAttribute('data-state', 'tracked');
    expect(attributeRow(1, 'ColorAdd_R')).toHaveTextContent('Tracked from cue 1');
    expect(attributeRow(1, 'ColorAdd_R')).toHaveTextContent('100%');
    expect(attributeRow(2, 'Dimmer')).toHaveAttribute('data-state', 'tracked');
    // Fixture 3 is not used here but is by cue 3: released.
    expect(
      document.querySelector('[role="rowgroup"][data-fixture="3"] [data-state="released"]'),
    ).not.toBeNull();
  });

  it('reads values the way a person would: preset chips and capability names', async () => {
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    expect(attributeRow(2, 'ColorAdd_R')).toHaveTextContent('P 1 Warm white');
    const capability = within(attributeRow(1, 'Shutter1Strobe')).getByRole('combobox', {
      name: 'Capability of 1 Front 1 Shutter1Strobe',
    });
    expect(capability).toHaveValue('strobe');
    expect(
      within(capability).getByRole('option', { name: 'Strobe slow to fast' }),
    ).toBeInTheDocument();
  });

  it('edits a raw value as a percentage and sends a patch for just that attribute', async () => {
    const user = userEvent.setup();
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    await user.dblClick(screen.getByRole('button', { name: 'Edit value of 1 Front 1 Dimmer' }));
    const input = await screen.findByRole('textbox', { name: 'Edit 1 Front 1 Dimmer' });
    expect(input).toHaveValue('25');
    await user.clear(input);
    await user.type(input, '75{Enter}');
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: cue2?.id,
      valuesPatch: { set: { [a.id]: { Dimmer: { kind: 'raw', value: 0.75 } } } },
    });
  });

  it('shows the one fade time of the cue and saves a new one', async () => {
    const user = userEvent.setup();
    const { program, cue1 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue1?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    const field = await screen.findByRole('textbox', { name: 'Fade time of this cue in seconds' });
    expect(field).toHaveValue('2');
    await user.clear(field);
    await user.type(field, '4.5{Enter}');
    await waitFor(() => expect(program.callsOf('cue.setTiming')).toHaveLength(1));
    expect(program.callsOf('cue.setTiming')[0]?.input).toEqual({
      cueId: cue1?.id,
      timing: { fadeSec: 4.5 },
    });
    // Nothing about split timing is left.
    expect(screen.queryByText(/Delay/i)).not.toBeInTheDocument();
    await user.clear(field);
    await user.type(field, 'soon{Enter}');
    expect(await screen.findByText(/Enter a time in seconds/)).toBeInTheDocument();
    expect(program.callsOf('cue.setTiming')).toHaveLength(1);
  });

  it('a single click does not edit a value; Enter and F2 on the focused value do', async () => {
    const user = userEvent.setup();
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    const value = screen.getByRole('button', { name: 'Edit value of 1 Front 1 Dimmer' });
    await user.click(value);
    expect(
      screen.queryByRole('textbox', { name: 'Edit 1 Front 1 Dimmer' }),
    ).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    const input = await screen.findByRole('textbox', { name: 'Edit 1 Front 1 Dimmer' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(input).not.toBeInTheDocument());
    screen.getByRole('button', { name: 'Edit value of 1 Front 1 Dimmer' }).focus();
    await user.keyboard('{F2}');
    expect(
      await screen.findByRole('textbox', { name: 'Edit 1 Front 1 Dimmer' }),
    ).toBeInTheDocument();
  });

  it('refuses an out of range percentage', async () => {
    const user = userEvent.setup();
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    await user.dblClick(screen.getByRole('button', { name: 'Edit value of 1 Front 1 Dimmer' }));
    const input = await screen.findByRole('textbox', { name: 'Edit 1 Front 1 Dimmer' });
    await user.clear(input);
    await user.type(input, '140{Enter}');
    expect(await screen.findByText('Enter a percentage from 0 to 100.')).toBeInTheDocument();
    expect(program.callsOf('cue.update')).toHaveLength(0);
  });

  it('switches to DMX values', async () => {
    const user = userEvent.setup();
    const { program, cue1 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue1?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    await user.click(screen.getByRole('button', { name: 'DMX' }));
    expect(attributeRow(1, 'Dimmer')).toHaveTextContent('255');
    expect(attributeRow(1, 'ColorAdd_G')).toHaveTextContent('153');
  });

  it('removes one recorded value, or a whole fixture, from the cue', async () => {
    const user = userEvent.setup();
    const { program, cue1 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue1?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    await user.click(screen.getByRole('button', { name: 'Remove 1 Front 1 Dimmer from this cue' }));
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toEqual({
      cueId: cue1?.id,
      valuesPatch: { remove: [{ fixtureId: a.id, attribute: 'Dimmer' }] },
    });
    await user.click(screen.getByRole('button', { name: 'Remove 2 Front 2 from this cue' }));
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(2));
    expect(program.callsOf('cue.update')[1]?.input).toEqual({
      cueId: cue1?.id,
      valuesPatch: { remove: [{ fixtureId: b.id }] },
    });
  });

  it('only offers removing what the cue itself records, not tracked values', async () => {
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    expect(
      screen.getByRole('button', { name: 'Remove 1 Front 1 Dimmer from this cue' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Remove 1 Front 1 ColorAdd_R from this cue' }),
    ).not.toBeInTheDocument();
  });

  it('filters by category chips and by the current selection', async () => {
    const user = userEvent.setup();
    const { program, cue1 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue1?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    const chips = screen.getByRole('group', { name: 'Show categories' });
    await user.click(within(chips).getByRole('button', { name: 'Color' }));
    expect(document.querySelector('[data-attribute="ColorAdd_R"]')).toBeNull();
    expect(attributeRow(1, 'Dimmer')).toBeInTheDocument();
    await user.click(within(chips).getByRole('button', { name: 'Color' }));
    expect(attributeRow(1, 'ColorAdd_R')).toBeInTheDocument();

    fixtureSelection.set([b.id]);
    await user.click(await screen.findByRole('button', { name: /Selected fixtures \(1\)/ }));
    expect(document.querySelector('[role="rowgroup"][data-fixture="1"]')).toBeNull();
    expect(document.querySelector('[role="rowgroup"][data-fixture="2"]')).not.toBeNull();
  });

  it('is not part of an Operator workflow: it cannot edit', async () => {
    const { program, cue1 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue1?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByRole('grid');
    expect(screen.getByRole('button', { name: 'Edit value of 1 Front 1 Dimmer' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
  });

  it('follows the focused cue when it changes', async () => {
    const { program, cue1, cue3 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue1?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('heading', { name: /^Cue 1 Intro/ });
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue3?.id ?? '');
    expect(await screen.findByRole('heading', { name: /^Cue 3 \(no name\)/ })).toBeInTheDocument();
    expect(attributeRow(3, 'Dimmer')).toHaveAttribute('data-state', 'recorded');
  });
});

describe('Cue Editor panel: carried values', () => {
  it('marks carried values in a tracking cue with the cue they come from, apart from its own', async () => {
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    const carried = attributeRow(1, 'ColorAdd_R');
    expect(carried).toHaveAttribute('data-carried', 'true');
    expect(carried).toHaveAttribute('title', 'Carried from cue 1');
    expect(attributeRow(1, 'Dimmer')).not.toHaveAttribute('data-carried');
    expect(attributeRow(1, 'Dimmer')).not.toHaveAttribute('title');
    expect(screen.getByRole('button', { name: 'Show carried values (4)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('hides carried values with the toggle and remembers the choice', async () => {
    const user = userEvent.setup();
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    const first = renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    await user.click(screen.getByRole('button', { name: /Show carried values/ }));
    expect(screen.getByRole('button', { name: /Show carried values/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    // Only what the cue sets is left: fixture 1's dimmer and strobe; fixture 2 is all carried.
    expect(document.querySelector('[data-carried="true"]')).toBeNull();
    expect(document.querySelector('[role="rowgroup"][data-fixture="2"]')).toBeNull();
    expect(attributeRow(1, 'Dimmer')).toBeInTheDocument();
    first.unmount();

    // Another panel (or a reload) starts with the same choice.
    resetShowCarried();
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    expect(screen.getByRole('button', { name: /Show carried values/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(document.querySelector('[data-carried="true"]')).toBeNull();
  });

  it('turns a carried value into one the cue sets when it is edited', async () => {
    const user = userEvent.setup();
    const { program, cue2 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue2?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    await user.dblClick(screen.getByRole('button', { name: 'Edit value of 1 Front 1 ColorAdd_R' }));
    const input = await screen.findByRole('textbox', { name: 'Edit 1 Front 1 ColorAdd_R' });
    await user.clear(input);
    await user.type(input, '40{Enter}');
    await waitFor(() => expect(program.callsOf('cue.update')).toHaveLength(1));
    expect(program.callsOf('cue.update')[0]?.input).toMatchObject({
      cueId: program.cuelists[0]?.cues[1]?.id,
      valuesPatch: { set: { [a.id]: { ColorAdd_R: { kind: 'raw', value: 0.4 } } } },
    });
  });

  it('has no toggle in a cue that carries nothing', async () => {
    const { program, cue1 } = setup();
    cueFocus.focusCue(program.cuelists[0]?.id ?? '', cue1?.id ?? '');
    renderProgram(<CueEditorPanel {...panelProps} />, { program });
    await screen.findByRole('grid');
    expect(screen.queryByRole('button', { name: /Show carried values/ })).toBeNull();
  });
});
