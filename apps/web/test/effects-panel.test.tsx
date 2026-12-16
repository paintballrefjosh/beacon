import { newId } from '@beacon/core';
import type { EffectId, EffectInstance, Fixture } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { effectsPanel } from '../src/panels/effects.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { fxEditorRequest } from '../src/state/fx-editor.js';
import { editTarget } from '../src/state/edit-target.js';
import { fixtureSelection } from '../src/state/selection.js';
import { quickDraft } from '../src/lib/fx-model.js';
import { FakeProgram, makeCue, makeCuelist, makePreset, renderProgram } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const EffectsPanel = effectsPanel.component;
const panelProps = {} as PanelProps;

const par = makeProfile(['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']);

beforeAll(() => {
  // jsdom has no canvas: the preview draws on a stub.
  const context = new Proxy(
    {},
    { get: (_target, key) => (key === 'canvas' ? {} : () => ({ width: 10 })), set: () => true },
  );
  HTMLCanvasElement.prototype.getContext = (() => context) as never;
});

beforeEach(() => {
  fixtureSelection.clear();
  editTarget.reset();
  fxEditorRequest.take();
});

function setup(count = 4) {
  const program = new FakeProgram();
  program.rig.profiles = [par];
  const fixtures: Fixture[] = Array.from({ length: count }, (_, i) =>
    makeFixture(par, i + 1, { position: { x: i * 2, y: 0, z: 3 } }),
  );
  program.rig.fixtures = fixtures;
  program.tempo = { bpm: 120, beatPhase: 0 };
  return { program, fixtures };
}

const lastSetEffect = (program: FakeProgram) =>
  program.callsOf('programmer.setEffect').at(-1)?.input['effect'] as Record<string, unknown>;

describe('Effects panel: editor', () => {
  it('shows the preview with one dot per selected fixture at its baked phase', async () => {
    const { program, fixtures } = setup(4);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    const preview = await screen.findByTestId('fx-preview');
    await waitFor(() => expect(preview).toHaveAttribute('data-dots', '4'));
    // Sine pulse in unison: every fixture at phase 0.
    expect(preview).toHaveAttribute('data-phases', '0,0,0,0');
    expect(screen.getByTestId('fx-target')).toHaveTextContent('Applies to the 4 selected fixtures');
    // Changing to a chase spreads them: 360 degrees over 4 fixtures.
    await userEvent.setup().click(within(screen.getByTestId('fx-kinds')).getByText('Color chase'));
    await waitFor(() => expect(preview).toHaveAttribute('data-phases', '0,0.25,0.5,0.75'));
    expect(preview).toHaveAttribute('data-kind', 'color-chase');
  });

  it('samples the preview on every frame without re-rendering', async () => {
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    const preview = await screen.findByTestId('fx-preview');
    const first = preview.getAttribute('data-cycles');
    await waitFor(() => expect(preview.getAttribute('data-cycles')).not.toBe(first), {
      timeout: 3000,
    });
  });

  it('builds a color chase and applies it to the selection', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(3);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-preview');
    await user.click(within(screen.getByTestId('fx-kinds')).getByText('Color chase'));
    await user.type(screen.getByLabelText('Effect name'), 'Red blue');
    await user.click(screen.getByRole('button', { name: 'Apply to selection' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    const effect = lastSetEffect(program);
    expect(effect).toMatchObject({
      name: 'Red blue',
      kind: 'color-chase',
      attributes: 'Color',
      mode: 'absolute',
      rate: { mode: 'tempo', multiplier: 1 },
      phase: { start: 0, spreadDeg: 360 },
      targets: { fixtureIds: fixtures.map((f) => f.id) },
    });
    expect(effect['colors']).toHaveLength(2);
    // The programmer now lists it as running, and the editor switched to "Update".
    expect(await within(screen.getByTestId('fx-running')).findByText('Red blue')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Update effect' })).toBeEnabled();
  });

  it('applies the chosen waveform, rate mode and spread', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-preview');
    await user.click(screen.getByRole('button', { name: 'Rate 2× of the beat' }));
    await user.click(within(screen.getByTestId('fx-waveforms')).getByText('Triangle'));
    await user.click(screen.getByRole('button', { name: 'Apply to selection' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    expect(lastSetEffect(program)).toMatchObject({
      kind: 'waveform',
      waveform: 'triangle',
      attributes: 'Intensity',
      rate: { mode: 'tempo', multiplier: 2 },
    });
    // The effect's own BPM.
    await user.click(screen.getByRole('button', { name: 'Own BPM' }));
    await user.click(screen.getByRole('button', { name: 'Update effect' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(2));
    expect(lastSetEffect(program)).toMatchObject({ rate: { mode: 'hz', hz: 2 } });
  });

  it('needs a selection to apply and says why', async () => {
    const { program } = setup();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-preview');
    const apply = screen.getByRole('button', { name: 'Apply to selection' });
    expect(apply).toBeDisabled();
    expect(apply).toHaveAttribute('title', 'Select fixtures first');
    expect(screen.getByTestId('fx-target')).toHaveTextContent(
      'Select fixtures to see their phases',
    );
    // The preview still shows demo fixtures.
    expect(screen.getByTestId('fx-preview')).toHaveAttribute('data-dots', '8');
  });

  it('reports invalid settings instead of applying', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-preview');
    await user.click(within(screen.getByTestId('fx-kinds')).getByText('Spatial'));
    const width = screen
      .getAllByLabelText('Width of one cycle')
      .find((e) => (e as HTMLInputElement).type !== 'range') as HTMLInputElement;
    fireEvent.change(width, { target: { value: '0' } });
    fireEvent.blur(width);
    await user.click(screen.getByRole('button', { name: 'Apply to selection' }));
    expect(await screen.findByText('Fix the highlighted settings before applying.')).toBeVisible();
    expect(program.callsOf('programmer.setEffect')).toHaveLength(0);
  });

  it('opens prefilled from a request (the Programmer quick buttons)', async () => {
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-preview');
    act(() =>
      fxEditorRequest.request({ ...quickDraft('rainbowChase'), name: 'Rainbow chase' }, false),
    );
    expect(await screen.findByDisplayValue('Rainbow chase')).toBeVisible();
    expect(screen.getByTestId('fx-preview')).toHaveAttribute('data-kind', 'color-chase');
  });

  it('is read-only without the programmer permission', async () => {
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program, role: 'operator' });
    await screen.findByTestId('fx-preview');
    expect(screen.getByRole('button', { name: 'Apply to selection' })).toBeDisabled();
    expect(screen.getByLabelText('Effect name')).toBeDisabled();
  });
});

describe('Effects panel: running effects', () => {
  function withRunning() {
    const { program, fixtures } = setup(2);
    const id = newId<EffectId>();
    program.programmer.effects = [
      {
        id,
        name: 'Pulse',
        targets: { fixtureIds: fixtures.map((f) => f.id) },
        kind: 'waveform',
        attributes: 'Intensity',
        waveform: 'sine',
        rate: { mode: 'tempo', multiplier: 2 },
        size: 1,
        offset: 0,
        mode: 'absolute',
        phase: { start: 0, spreadDeg: 0 },
        grouping: { blocks: 1, wings: 1, direction: 'forward' },
      },
    ];
    return { program, fixtures, id };
  }

  it('marks a running effect that plays on a selected fixture, and the tab', async () => {
    const { program, fixtures } = withRunning();
    const TabMark = effectsPanel.tabMark;
    if (!TabMark) throw new Error('the Effects panel has no tab mark');
    renderProgram(
      <>
        <TabMark>
          <span>Effects</span>
        </TabMark>
        <EffectsPanel {...panelProps} />
      </>,
      { program },
    );
    const running = await screen.findByTestId('fx-running');
    const row = await waitFor(() => {
      const found = running.querySelector('[data-effect-id]');
      if (!found) throw new Error('no running effect');
      return found;
    });
    expect(row).not.toHaveAttribute('data-assigned');
    act(() => fixtureSelection.set([fixtures[1]?.id ?? '']));
    await waitFor(() => expect(row).toHaveAttribute('data-assigned', 'true'));
    expect(screen.getByText('Effects').parentElement).toHaveAttribute('data-set', 'true');
  });

  it('loads the effect a newly selected fixture plays and marks the cards it sets', async () => {
    const { program, fixtures } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByText('Pulse');
    const card = (name: string) => screen.getByRole('region', { name });
    // Nothing selected: a new effect, no card marked.
    expect(screen.getByLabelText('Effect name')).toHaveValue('');
    expect(card('Rate')).not.toHaveAttribute('data-set');

    act(() => fixtureSelection.set([fixtures[0]?.id ?? '']));
    expect(await screen.findByDisplayValue('Pulse')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Update effect' })).toBeEnabled();
    // What it drives and its waveform always; Rate is 2× (not the default 1×); the rest are
    // a new effect's values.
    await waitFor(() => expect(card('Rate')).toHaveAttribute('data-set', 'true'));
    expect(card('Drives')).toHaveAttribute('data-set', 'true');
    expect(within(card('Rate')).getByText('Set')).toBeVisible();
    expect(card('Level')).not.toHaveAttribute('data-set');
    expect(card('Fades')).not.toHaveAttribute('data-set');

    // A selection without an effect makes way for a new one.
    act(() => fixtureSelection.clear());
    await waitFor(() => expect(screen.getByLabelText('Effect name')).toHaveValue(''));
    expect(card('Rate')).not.toHaveAttribute('data-set');
  });

  it('marks the cards of an effect a selected cue plays, recorded in it or tracked', async () => {
    const { program, fixtures } = withRunning();
    const effect = { ...(program.programmer.effects[0] as EffectInstance), name: 'Back wash' };
    program.programmer.effects = [];
    const list = makeCuelist(1, 'Sarajevo', (id) => [
      makeCue(id, '1', { mode: 'tracking', effects: [effect] }),
      makeCue(id, '2', { mode: 'tracking' }),
    ]);
    program.cuelists = [list];
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    const card = (name: string) => screen.getByRole('region', { name });
    act(() => {
      fixtureSelection.set([fixtures[0]?.id ?? '']);
      editTarget.setCues(list.id, [list.cues[1]?.id ?? '']);
    });
    // Cue 2 holds no effect itself; cue 1's carries over, so its cards light up.
    expect(await screen.findByDisplayValue('Back wash')).toBeVisible();
    await waitFor(() => expect(card('Rate')).toHaveAttribute('data-set', 'true'));
    expect(card('Drives')).toHaveAttribute('data-set', 'true');
    act(() => editTarget.reset());
  });

  it('lists every effect applied to the selection, tags a preset one and shows its settings', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = withRunning();
    const own = program.programmer.effects[0] as EffectInstance;
    const preset = makePreset('effects', 1, 'Slow wave');
    preset.effects = [
      {
        ...own,
        id: newId<EffectId>(),
        name: 'Wave',
        targets: {},
        rate: { mode: 'tempo', multiplier: 4 },
      },
    ];
    program.presets = [preset];
    program.programmer.values = {
      [fixtures[0]?.id ?? '']: {
        Preset_Effects: { kind: 'preset', presetId: preset.id },
      },
    } as never;
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByText('Pulse');
    // Nothing selected: the card is there, greyed out and empty.
    const idleCard = screen.getByTestId('fx-applied');
    expect(idleCard).toHaveAttribute('inert');
    expect(within(idleCard).getByText(/Select fixtures to see/)).toBeVisible();
    act(() => fixtureSelection.set([fixtures[0]?.id ?? '']));
    const list = await screen.findByTestId('fx-applied');
    const rows = await waitFor(() => {
      const found = list.querySelectorAll('tbody tr');
      if (found.length !== 2) throw new Error(`${found.length} rows`);
      return found;
    });
    expect(within(list).getByText('Preset: Slow wave')).toBeVisible();
    expect(rows[0]).toHaveTextContent('Pulse');
    expect(rows[0]).toHaveTextContent('Live');
    // The first one is shown; a click on the preset's effect shows its settings, to change them.
    expect(await screen.findByDisplayValue('Pulse')).toBeVisible();
    await user.click(within(list).getByRole('button', { name: 'Show the settings of Wave' }));
    expect(await screen.findByDisplayValue('Wave')).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Rate' })).toHaveAttribute('data-set', 'true'),
    );
    await user.click(screen.getByRole('button', { name: 'Update effect' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    expect(program.callsOf('programmer.setEffect')[0]?.input['replaces']).toBe(
      `${preset.id}:${preset.effects?.[0]?.id ?? ''}`,
    );
  });

  it('changes and removes an effect of the selected cue, for all its lights or the selected', async () => {
    const user = userEvent.setup();
    const { program, fixtures, id } = withRunning();
    const effect = { ...(program.programmer.effects[0] as EffectInstance), name: 'Back wash' };
    program.programmer.effects = [];
    const list = makeCuelist(1, 'Sarajevo', (listId) => [
      makeCue(listId, '1', { mode: 'tracking', effects: [effect] }),
      makeCue(listId, '2', { mode: 'tracking' }),
    ]);
    program.cuelists = [list];
    const cue = list.cues[1];
    program.on('cue.setEffect', (input) => ({ cue, effect: input['effect'] }));
    program.on('cue.removeEffect', () => ({ cue }));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    act(() => {
      fixtureSelection.set([fixtures[0]?.id ?? '']);
      editTarget.setCues(list.id, [cue?.id ?? '']);
    });
    expect(await screen.findByDisplayValue('Back wash')).toBeVisible();
    await user.click(await screen.findByRole('button', { name: 'Update in cue 2' }));
    await waitFor(() => expect(program.callsOf('cue.setEffect')).toHaveLength(1));
    expect(program.callsOf('cue.setEffect')[0]?.input).toMatchObject({
      cueId: cue?.id,
      effect: { id, targets: { fixtureIds: fixtures.map((f) => f.id) } },
    });
    await user.click(await screen.findByRole('button', { name: 'Update the selected light only' }));
    await waitFor(() => expect(program.callsOf('cue.setEffect')).toHaveLength(2));
    expect(program.callsOf('cue.setEffect')[1]?.input).toMatchObject({
      replaces: id,
      fixtureIds: [fixtures[0]?.id],
    });
    await user.click(await screen.findByRole('button', { name: 'Remove effect' }));
    await waitFor(() => expect(program.callsOf('cue.removeEffect')).toHaveLength(1));
    expect(program.callsOf('cue.removeEffect')[0]?.input).toEqual({
      cueId: cue?.id,
      effectId: id,
    });
    expect(program.callsOf('programmer.setEffect')).toHaveLength(0);
    act(() => editTarget.reset());
  });

  it('adds a new effect to the selected cue instead of Live', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    const list = makeCuelist(1, 'Main', (listId) => [makeCue(listId, '7', { mode: 'tracking' })]);
    program.cuelists = [list];
    program.on('cue.setEffect', (input) => ({ cue: list.cues[0], effect: input['effect'] }));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    act(() => {
      fixtureSelection.set(fixtures.map((f) => f.id));
      editTarget.setCues(list.id, [list.cues[0]?.id ?? '']);
    });
    await user.click(await screen.findByRole('button', { name: 'Add to cue 7' }));
    await waitFor(() => expect(program.callsOf('cue.setEffect')).toHaveLength(1));
    expect(program.callsOf('programmer.setEffect')).toHaveLength(0);
    expect(await screen.findByText('Added Waveform effect to cue 7')).toBeVisible();
    act(() => editTarget.reset());
  });

  it('keeps unapplied changes when the selection changes', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByText('Pulse');
    await user.type(screen.getByLabelText('Effect name'), 'Mine');
    act(() => fixtureSelection.set([fixtures[0]?.id ?? '']));
    await screen.findByRole('button', { name: 'Apply to selection' });
    expect(screen.getByLabelText('Effect name')).toHaveValue('Mine');
  });

  it('saves the effects of the selection as an FX preset', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByText('Pulse');
    const save = screen.getByRole('button', { name: 'Save as preset' });
    expect(save).toBeDisabled();
    act(() => fixtureSelection.set([fixtures[0]?.id ?? '']));
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    const dialog = await screen.findByRole('dialog', { name: 'Record preset' });
    expect(within(dialog).getByRole('combobox', { name: 'Category' })).toHaveValue('Effects');
    expect(within(dialog).getByRole('checkbox', { name: 'Effects' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Intensity' })).not.toBeChecked();
  });

  it('lists them with their rate and stops one', async () => {
    const user = userEvent.setup();
    const { program, id } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    const running = await screen.findByTestId('fx-running');
    expect(await within(running).findByText('Pulse')).toBeVisible();
    expect(within(running).getByText('Sine · 2× beat')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Stop effect Pulse' }));
    await waitFor(() =>
      expect(program.callsOf('programmer.removeEffect').map((c) => c.input)).toEqual([
        { effectId: id },
      ]),
    );
    await waitFor(() => expect(within(running).getByText(/No effects are running/)).toBeVisible());
  });

  it('stops them all', async () => {
    const user = userEvent.setup();
    const { program } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByText('Pulse');
    await user.click(screen.getByRole('button', { name: 'Stop all' }));
    await waitFor(() => expect(program.callsOf('programmer.clearEffects')).toHaveLength(1));
  });

  it('edits a running effect in place: Update re-sends the same id and targets', async () => {
    const user = userEvent.setup();
    const { program, fixtures, id } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Edit effect Pulse' }));
    expect(screen.getByDisplayValue('Pulse')).toBeVisible();
    expect(screen.getByTestId('fx-target')).toHaveTextContent(
      'Targets 2 fixtures (from the effect)',
    );
    await user.click(screen.getByRole('button', { name: 'Update effect' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    expect(lastSetEffect(program)).toMatchObject({
      id,
      name: 'Pulse',
      targets: { fixtureIds: fixtures.map((f) => f.id) },
    });
  });

  it('removes the effect being edited', async () => {
    const user = userEvent.setup();
    const { program, id } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Edit effect Pulse' }));
    await user.click(screen.getByRole('button', { name: 'Remove effect' }));
    await waitFor(() =>
      expect(program.callsOf('programmer.removeEffect').map((c) => c.input['effectId'])).toEqual([
        id,
      ]),
    );
  });
});

describe('Effects panel: library', () => {
  const template = (name: string) => ({
    id: newId<EffectId>(),
    name,
    effect: {
      name,
      targets: { fixtureIds: [] },
      kind: 'color-chase',
      attributes: 'Color',
      colors: [
        { r: 1, g: 0, b: 0, w: 0 },
        { r: 0, g: 0, b: 1, w: 0 },
      ],
      rate: { mode: 'tempo', multiplier: 1 },
      size: 1,
      offset: 0,
      mode: 'absolute',
      phase: { start: 0, spreadDeg: 360 },
      grouping: { blocks: 1, wings: 1, direction: 'forward' },
    },
  });

  it('lists the saved effects', async () => {
    const { program } = setup();
    program.library = [template('Police')];
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    const library = await screen.findByTestId('fx-library');
    expect(await within(library).findByText('Police')).toBeVisible();
    expect(within(library).getByText('Color chase · 1× beat')).toBeVisible();
  });

  it('says when it is empty', async () => {
    const { program } = setup();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    expect(await screen.findByText(/No saved effects yet/)).toBeVisible();
  });

  it('saves the effect as a template', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-preview');
    await user.click(within(screen.getByTestId('fx-kinds')).getByText('Color chase'));
    await user.click(screen.getByRole('button', { name: 'Save as template' }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('Effect name');
    await user.clear(input);
    await user.type(input, 'Red blue');
    await user.click(within(dialog).getByRole('button', { name: 'Save as template' }));
    await waitFor(() => expect(program.callsOf('effect.create')).toHaveLength(1));
    const call = program.callsOf('effect.create')[0];
    expect(call?.input['name']).toBe('Red blue');
    expect(call?.input['effect']).toMatchObject({ kind: 'color-chase', name: 'Red blue' });
    expect(await within(screen.getByTestId('fx-library')).findByText('Red blue')).toBeVisible();
  });

  it('applies a template to the selection under a new id', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    const entry = template('Police');
    program.library = [entry];
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Apply Police to the selection' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    const effect = lastSetEffect(program);
    expect(effect).toMatchObject({
      name: 'Police',
      kind: 'color-chase',
      targets: { fixtureIds: fixtures.map((f) => f.id) },
    });
    expect(effect['id']).not.toBe(entry.id);
  });

  it('cannot apply a template without a selection', async () => {
    const { program } = setup();
    program.library = [template('Police')];
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    expect(
      await screen.findByRole('button', { name: 'Apply Police to the selection' }),
    ).toBeDisabled();
  });

  it('renames a template', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    const entry = template('Police');
    program.library = [entry];
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Rename Police' }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('Effect name');
    await user.clear(input);
    await user.type(input, 'Emergency');
    await user.click(within(dialog).getByRole('button', { name: 'Rename' }));
    await waitFor(() =>
      expect(program.callsOf('effect.update').map((c) => c.input)).toEqual([
        { effectId: entry.id, patch: { name: 'Emergency' } },
      ]),
    );
    expect(await within(screen.getByTestId('fx-library')).findByText('Emergency')).toBeVisible();
  });

  it('deletes a template after confirming', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    const entry = template('Police');
    program.library = [entry];
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Delete Police' }));
    const dialog = await screen.findByRole('dialog');
    expect(program.callsOf('effect.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() =>
      expect(program.callsOf('effect.delete').map((c) => c.input)).toEqual([
        { effectId: entry.id },
      ]),
    );
    await waitFor(() => expect(screen.queryByText('Police')).toBeNull());
  });

  it('copies a template into the editor', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    program.library = [template('Police')];
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Edit a copy of Police' }));
    expect(screen.getByDisplayValue('Police')).toBeVisible();
    expect(screen.getByTestId('fx-preview')).toHaveAttribute('data-kind', 'color-chase');
  });
});
