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
  localStorage.removeItem('beacon.fx.filterSelection');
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

/** Open the editor on a new effect (needs a selection). */
async function addEffect(user = userEvent.setup()): Promise<void> {
  const add = await screen.findByRole('button', { name: 'Add effect' });
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
  await screen.findByTestId('fx-preview');
}

const list = () => screen.getByTestId('fx-list');

describe('Effects panel: editor', () => {
  it('shows the preview with one dot per selected fixture at its baked phase', async () => {
    const { program, fixtures } = setup(4);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await addEffect();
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
    await addEffect();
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
    await addEffect();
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
    // The programmer now lists it as running; further changes need no button.
    expect(await within(list()).findByText('Red blue')).toBeVisible();
    expect(await screen.findByTestId('fx-applies')).toHaveTextContent('Changes apply at once');
    expect(screen.queryByRole('button', { name: 'Apply to selection' })).toBeNull();
  });

  it('applies the chosen waveform, rate mode and spread', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await addEffect();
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
    await screen.findByTestId('fx-applies');
    await user.click(screen.getByRole('button', { name: 'Own BPM' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(2));
    expect(lastSetEffect(program)).toMatchObject({ rate: { mode: 'hz', hz: 2 } });
  });

  it('switches from Spread to Overlap, and sets what the speed counts', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await addEffect();
    expect(screen.queryByRole('button', { name: 'Per cycle' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Overlap' }));
    // Overlap takes the place of Spread; one at a time and per cycle to begin with.
    expect(screen.queryByRole('spinbutton', { name: 'Spread' })).toBeNull();
    expect(screen.getByRole('spinbutton', { name: 'Overlap' })).toHaveValue(0);
    expect(screen.getByRole('button', { name: 'Per cycle' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.change(screen.getByRole('slider', { name: 'Overlap' }), { target: { value: '40' } });
    await user.click(screen.getByRole('button', { name: 'Per fixture' }));
    await user.click(screen.getByRole('button', { name: 'Apply to selection' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    expect(lastSetEffect(program)).toMatchObject({ overlap: { amount: 0.4, per: 'fixture' } });
    // Back to Spread on the running effect.
    await screen.findByTestId('fx-applies');
    await user.click(screen.getByRole('button', { name: 'Spread' }));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(2));
    expect(lastSetEffect(program)).not.toHaveProperty('overlap');
    // A spatial effect is a wave with a width, or takes turns.
    await user.click(within(screen.getByTestId('fx-kinds')).getByText('Spatial'));
    expect(screen.getByRole('button', { name: 'Wave' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('spinbutton', { name: 'Width of one cycle' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Overlap' }));
    expect(screen.queryByRole('spinbutton', { name: 'Width of one cycle' })).toBeNull();
    expect(screen.getByRole('spinbutton', { name: 'Overlap' })).toHaveValue(0);
    expect(screen.getByRole('button', { name: 'Per cycle' })).toBeVisible();
  });

  it('shows only the list and a disabled Add effect with nothing selected', async () => {
    const { program } = setup();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    const add = await screen.findByRole('button', { name: 'Add effect' });
    expect(add).toBeDisabled();
    expect(add).toHaveAttribute('title', 'Select fixtures first');
    expect(within(list()).getByText('No effects.')).toBeVisible();
    expect(screen.queryByTestId('fx-preview')).toBeNull();
    expect(screen.queryByTestId('fx-library')).toBeNull();
  });

  it('reports invalid settings instead of applying', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await addEffect();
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
    await addEffect();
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
    expect(await screen.findByRole('button', { name: 'Add effect' })).toBeDisabled();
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

  const open = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(await screen.findByRole('button', { name: `Edit ${name}` }));
  };
  const card = (name: string) => screen.getByRole('region', { name });

  it('lists all effects, and only the selection’s while filtering by selection', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = withRunning();
    const own = program.programmer.effects[0] as EffectInstance;
    program.programmer.effects = [
      { ...own, targets: { fixtureIds: [fixtures[0]?.id ?? ''] as never } },
    ];
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-list');
    expect(await within(list()).findByText('Pulse')).toBeVisible();
    expect(within(list()).getByText('Sine · 2× beat')).toBeVisible();
    act(() => fixtureSelection.set([fixtures[1]?.id ?? '']));
    expect(within(list()).getByText('No effects on the selected fixtures.')).toBeVisible();
    await user.click(screen.getByRole('checkbox', { name: 'Filter by selection' }));
    expect(within(list()).getByText('Pulse')).toBeVisible();
    expect(screen.queryByTestId('fx-preview')).toBeNull();
  });

  it('a click on a row selects the effect’s fixtures and opens its settings', async () => {
    const user = userEvent.setup();
    const { program, fixtures, id } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await open(user, 'Pulse');
    expect(fixtureSelection.get()).toEqual(fixtures.map((f) => f.id));
    expect(screen.getByDisplayValue('Pulse')).toBeVisible();
    await waitFor(() => expect(card('Rate')).toHaveAttribute('data-set', 'true'));
    expect(card('Level')).not.toHaveAttribute('data-set');
    // Opening alone changes nothing; a change takes effect without a button.
    expect(program.callsOf('programmer.setEffect')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Apply to selection' })).toBeNull();
    await user.click(within(screen.getByTestId('fx-waveforms')).getByText('Triangle'));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    expect(lastSetEffect(program)).toMatchObject({
      id,
      targets: { fixtureIds: fixtures.map((f) => f.id) },
    });
    // Another selection that the effect does not play on closes it.
    act(() => fixtureSelection.clear());
    await waitFor(() => expect(screen.queryByTestId('fx-preview')).toBeNull());
  });

  it('tags a preset’s effect and changes a copy of it', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = withRunning();
    const own = program.programmer.effects[0] as EffectInstance;
    const preset = makePreset('effects', 1, 'Slow wave');
    preset.effects = [{ ...own, id: newId<EffectId>(), name: 'Wave', targets: {} }];
    program.presets = [preset];
    program.programmer.values = {
      [fixtures[0]?.id ?? '']: { Preset_Effects: { kind: 'preset', presetId: preset.id } },
    } as never;
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByTestId('fx-list');
    expect(await within(list()).findByText('Preset: Slow wave')).toBeVisible();
    await open(user, 'Wave');
    await user.click(within(screen.getByTestId('fx-waveforms')).getByText('Triangle'));
    await waitFor(() => expect(program.callsOf('programmer.setEffect')).toHaveLength(1));
    expect(program.callsOf('programmer.setEffect')[0]?.input['replaces']).toBe(
      `${preset.id}:${preset.effects?.[0]?.id ?? ''}`,
    );
  });

  it('lists, changes and stops the effects of the selected cue, Live’s tagged', async () => {
    const user = userEvent.setup();
    const { program, fixtures, id } = withRunning();
    const effect = { ...(program.programmer.effects[0] as EffectInstance), name: 'Back wash' };
    const cues = makeCuelist(1, 'Sarajevo', (listId) => [
      makeCue(listId, '1', { mode: 'tracking', effects: [effect] }),
      makeCue(listId, '2', { mode: 'tracking' }),
    ]);
    // Live still runs "Pulse" on top of the cue.
    program.programmer.effects = [{ ...effect, id: newId<EffectId>(), name: 'Pulse' }];
    program.cuelists = [cues];
    const cue = cues.cues[1];
    program.on('cue.setEffect', (input) => ({ cue, effect: input['effect'] }));
    program.on('cue.removeEffect', () => ({ cue }));
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    act(() => editTarget.setCues(cues.id, [cue?.id ?? '']));
    expect(await screen.findByRole('region', { name: 'Effects in cue 2' })).toBeVisible();
    expect(await within(list()).findByText('Live')).toBeVisible();
    // A Live effect over a cue only selects its fixtures; it can be stopped here.
    await open(user, 'Pulse');
    expect(screen.queryByTestId('fx-preview')).toBeNull();

    await open(user, 'Back wash');
    expect(fixtureSelection.get()).toEqual(fixtures.map((f) => f.id));
    await user.click(within(screen.getByTestId('fx-waveforms')).getByText('Triangle'));
    await waitFor(() => expect(program.callsOf('cue.setEffect')).toHaveLength(1));
    act(() => fixtureSelection.set([fixtures[0]?.id ?? '']));
    expect(screen.getByTestId('fx-applies')).toHaveTextContent('to the selected light only');
    await user.click(within(screen.getByTestId('fx-waveforms')).getByText('Square'));
    await waitFor(() => expect(program.callsOf('cue.setEffect')).toHaveLength(2));
    expect(program.callsOf('cue.setEffect')[1]?.input).toMatchObject({
      replaces: id,
      fixtureIds: [fixtures[0]?.id],
    });
    await user.click(screen.getByRole('button', { name: 'Stop effect Back wash' }));
    await waitFor(() => expect(program.callsOf('cue.removeEffect')).toHaveLength(1));
    expect(program.callsOf('cue.removeEffect')[0]?.input).toEqual({
      cueId: cue?.id,
      effectId: id,
    });
    await user.click(screen.getByRole('button', { name: 'Stop effect Pulse' }));
    await waitFor(() => expect(program.callsOf('programmer.removeEffect')).toHaveLength(1));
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
    await addEffect(user);
    await user.click(await screen.findByRole('button', { name: 'Add to cue 7' }));
    await waitFor(() => expect(program.callsOf('cue.setEffect')).toHaveLength(1));
    expect(program.callsOf('programmer.setEffect')).toHaveLength(0);
    expect(await screen.findByText('Added Waveform effect to cue 7')).toBeVisible();
    act(() => editTarget.reset());
  });

  it('keeps a new effect being built when the selection changes', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = withRunning();
    fixtureSelection.set([fixtures[1]?.id ?? '']);
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await addEffect(user);
    await user.type(screen.getByLabelText('Effect name'), 'Mine');
    act(() => fixtureSelection.set([fixtures[0]?.id ?? '']));
    expect(screen.getByLabelText('Effect name')).toHaveValue('Mine');
  });

  it('saves the effects of the selection as an FX preset', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await open(user, 'Pulse');
    act(() => fixtureSelection.set([fixtures[0]?.id ?? '']));
    const save = screen.getByRole('button', { name: 'Save as preset' });
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    const dialog = await screen.findByRole('dialog', { name: 'Record preset' });
    expect(within(dialog).getByRole('combobox', { name: 'Category' })).toHaveValue('Effects');
    expect(within(dialog).getByRole('checkbox', { name: 'Effects' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Intensity' })).not.toBeChecked();
  });

  it('stops one', async () => {
    const user = userEvent.setup();
    const { program, id } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Stop effect Pulse' }));
    await waitFor(() =>
      expect(program.callsOf('programmer.removeEffect').map((c) => c.input)).toEqual([
        { effectId: id },
      ]),
    );
    await waitFor(() => expect(within(list()).getByText('No effects.')).toBeVisible());
  });

  it('stops them all', async () => {
    const user = userEvent.setup();
    const { program } = withRunning();
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    await screen.findByText('Pulse');
    await user.click(screen.getByRole('button', { name: 'Stop all' }));
    await waitFor(() => expect(program.callsOf('programmer.clearEffects')).toHaveLength(1));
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

  /** The library shows with the editor. */
  function renderEditor(program: FakeProgram) {
    renderProgram(<EffectsPanel {...panelProps} />, { program });
    act(() => fxEditorRequest.request(quickDraft('intensityPulse'), false));
  }

  it('lists the saved effects', async () => {
    const { program } = setup();
    program.library = [template('Police')];
    renderEditor(program);
    const library = await screen.findByTestId('fx-library');
    expect(await within(library).findByText('Police')).toBeVisible();
    expect(within(library).getByText('Color chase · 1× beat')).toBeVisible();
  });

  it('says when it is empty', async () => {
    const { program } = setup();
    renderEditor(program);
    expect(await screen.findByText(/No saved effects yet/)).toBeVisible();
  });

  it('saves the effect as a template', async () => {
    const user = userEvent.setup();
    const { program, fixtures } = setup(2);
    fixtureSelection.set(fixtures.map((f) => f.id));
    renderEditor(program);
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
    renderEditor(program);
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
    renderEditor(program);
    expect(
      await screen.findByRole('button', { name: 'Apply Police to the selection' }),
    ).toBeDisabled();
  });

  it('renames a template', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    const entry = template('Police');
    program.library = [entry];
    renderEditor(program);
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
    renderEditor(program);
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
    renderEditor(program);
    await user.click(await screen.findByRole('button', { name: 'Edit a copy of Police' }));
    expect(screen.getByDisplayValue('Police')).toBeVisible();
    expect(screen.getByTestId('fx-preview')).toHaveAttribute('data-kind', 'color-chase');
  });
});
