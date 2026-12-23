import { newId } from '@beacon/core';
import type { FixtureId } from '@beacon/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { presetsPanel } from '../src/panels/presets.js';
import { editTarget } from '../src/state/edit-target.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, makePreset, renderProgram, makeCue, makeCuelist } from './program-helpers.js';

const PresetsPanel = presetsPanel.component;
const panelProps = {} as PanelProps;

const f = newId<FixtureId>();
const rgb = (r: number, g: number, b: number) => ({
  [f]: {
    ColorAdd_R: { kind: 'raw' as const, value: r },
    ColorAdd_G: { kind: 'raw' as const, value: g },
    ColorAdd_B: { kind: 'raw' as const, value: b },
  },
});

function setup() {
  const program = new FakeProgram();
  program.presets = [
    makePreset('Intensity', 1, 'Full', { [f]: { Dimmer: { kind: 'raw', value: 1 } } }),
    makePreset('Color', 1, 'Warm', rgb(1, 0.5, 0.1)),
    makePreset('Color', 2, 'Blue', rgb(0, 0, 1), 'venue'),
    makePreset('Position', 1, 'Pulpit'),
  ];
  return program;
}

const rightClick = (user: ReturnType<typeof userEvent.setup>, target: HTMLElement) =>
  user.pointer({ keys: '[MouseRight]', target });

describe('Presets panel: recording from the current values', () => {
  beforeEach(() => fixtureSelection.clear());

  it('records the selected fixtures with only the value types left ticked', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('preset.recordFromOutput', () => ({
      preset: makePreset('All', 1, 'Mine'),
      created: true,
    }));
    fixtureSelection.set(['fx-a', 'fx-b']);
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^All/ }));
    await user.click(screen.getByRole('button', { name: 'Record' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('radio', { name: /Selected fixtures \(2\)/ })).toBeChecked();
    // The All category ticks every value type; untick all but intensity.
    for (const name of ['Color', 'Position', 'Beam', 'Other']) {
      await user.click(within(dialog).getByRole('checkbox', { name }));
    }
    await user.click(within(dialog).getByRole('button', { name: 'Record preset' }));
    await waitFor(() => expect(program.callsOf('preset.recordFromOutput')).toHaveLength(1));
    expect(program.callsOf('preset.recordFromOutput')[0]?.input).toMatchObject({
      category: 'All',
      source: 'selected',
      fixtureIds: ['fx-a', 'fx-b'],
      families: ['Intensity'],
    });
  });

  it('needs a value type and a selection before recording selected fixtures', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup() });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await user.click(screen.getByRole('button', { name: 'Record' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('radio', { name: /Selected fixtures/ }));
    expect(within(dialog).getByText(/No fixtures are selected/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Record preset' })).toBeDisabled();
    await user.click(within(dialog).getByRole('radio', { name: 'All fixtures' }));
    await user.click(within(dialog).getByRole('checkbox', { name: 'Color' }));
    expect(within(dialog).getByText('Tick at least one value type.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Record preset' })).toBeDisabled();
  });
});

describe('Presets panel: where recorded values come from', () => {
  beforeEach(() => fixtureSelection.clear());
  afterEach(() => editTarget.reset());

  /** A cuelist whose cue 3 tracks from cue 1 and references an FX preset. */
  function withCues() {
    const program = setup();
    const fx = makePreset('All', 9, 'Pulse');
    fx.effects = [{ id: 'fx' } as never];
    program.presets.push(fx);
    program.cuelists = [
      makeCuelist(1, 'Worship Set', (id) => [
        makeCue(id, '1', {
          values: { [f]: { Preset_All: { kind: 'preset', presetId: fx.id } } },
          effects: [{ id: 'own' } as never],
        }),
        makeCue(id, '3', { mode: 'tracking' }),
      ]),
    ];
    program.on('preset.recordFromOutput', () => ({
      preset: makePreset('Color', 3, 'Mine'),
      created: true,
    }));
    return program;
  }

  async function openRecord(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await user.click(screen.getByRole('button', { name: 'Record' }));
    return screen.findByRole('dialog');
  }

  it('names the selected cue and sends it', async () => {
    const user = userEvent.setup();
    const program = withCues();
    const list = program.cuelists[0]!;
    editTarget.setCues(list.id, [list.cues[1]!.id]);
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    const dialog = await openRecord(user);
    expect(await within(dialog).findByText('From Cue 3 in Worship Set')).toBeInTheDocument();
    // The cue's effects come along with the Effects value type.
    await user.click(within(dialog).getByRole('checkbox', { name: 'Effects' }));
    await user.click(within(dialog).getByRole('button', { name: 'Record preset' }));
    await waitFor(() => expect(program.callsOf('preset.recordFromOutput')).toHaveLength(1));
    expect(program.callsOf('preset.recordFromOutput')[0]?.input).toMatchObject({
      cueId: list.cues[1]!.id,
      families: ['Color', 'Effects'],
    });
  });

  it('says From Live and sends no cue when no cue is selected', async () => {
    const user = userEvent.setup();
    const program = withCues();
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    const dialog = await openRecord(user);
    expect(within(dialog).getByText('From Live')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Record preset' }));
    await waitFor(() => expect(program.callsOf('preset.recordFromOutput')).toHaveLength(1));
    expect(program.callsOf('preset.recordFromOutput')[0]?.input).not.toHaveProperty('cueId');
  });

  it('records nothing while several cues are selected', async () => {
    const user = userEvent.setup();
    const program = withCues();
    const list = program.cuelists[0]!;
    editTarget.setCues(
      list.id,
      list.cues.map((c) => c.id),
    );
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    const dialog = await openRecord(user);
    expect(within(dialog).getByText(/^2 cues are selected/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Record preset' })).toBeDisabled();
  });
});

describe('Presets panel: right-click menu', () => {
  beforeEach(() => fixtureSelection.clear());

  it('offers Apply, Edit, Update, Duplicate and Delete on a preset', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('preset.duplicate', () => makePreset('Color', 3, 'Warm copy'));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await rightClick(user, screen.getByRole('button', { name: /Warm/ }));
    const menu = await screen.findByRole('menu', { name: 'Preset Warm' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual([
      'Apply',
      'Edit…F2',
      'Update from current values…',
      'Duplicate',
      'Approve',
      'Delete…',
    ]);
    await user.click(within(menu).getByRole('menuitem', { name: 'Duplicate' }));
    await waitFor(() => expect(program.callsOf('preset.duplicate')).toHaveLength(1));
    expect(program.callsOf('preset.duplicate')[0]?.input).toEqual({
      presetId: program.presets[1]?.id,
    });
    expect(await screen.findByText('Duplicated as Warm copy.')).toBeInTheDocument();
  });

  it('updates a preset from the current values, keeping its number and category', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('preset.recordFromOutput', () => ({ preset: program.presets[1], created: false }));
    fixtureSelection.set(['fx-a']);
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await rightClick(user, screen.getByRole('button', { name: /Warm/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Update from current values…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Update preset Warm' });
    await user.click(within(dialog).getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(program.callsOf('preset.recordFromOutput')).toHaveLength(1));
    expect(program.callsOf('preset.recordFromOutput')[0]?.input).toMatchObject({
      category: 'Color',
      number: 1,
      name: 'Warm',
      scope: 'show',
      source: 'selected',
      families: ['Color'],
    });
  });

  it('opens from the keyboard and deletes after a confirmation', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('preset.delete', (input) => ({
      presetId: input['presetId'],
      deleted: true,
      mode: input['mode'],
      references: { cues: 0, cuelists: 0, entries: 0 },
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    screen.getByRole('button', { name: /Warm/ }).focus();
    await user.keyboard('{Shift>}{F10}{/Shift}');
    const menu = await screen.findByRole('menu', { name: 'Preset Warm' });
    await user.click(within(menu).getByRole('menuitem', { name: 'Delete…' }));
    const dialog = await screen.findByRole('dialog');
    expect(program.callsOf('preset.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('preset.delete')).toHaveLength(1));
  });

  it('opens from the context-menu key and edits', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    screen.getByRole('button', { name: /Warm/ }).focus();
    await user.keyboard('{ContextMenu}');
    await user.click(await screen.findByRole('menuitem', { name: /^Edit/ }));
    expect(await screen.findByRole('dialog', { name: 'Preset Warm' })).toBeInTheDocument();
  });

  it('is not offered to someone who cannot program', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup(), role: 'operator' });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await rightClick(user, screen.getByRole('button', { name: /Warm/ }));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });
});

describe('Presets panel: categories', () => {
  beforeEach(() => fixtureSelection.clear());

  it('lets an admin add a category with its value types', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('presetCategory.create', (input) => ({
      id: 'Cnew',
      name: input['name'],
      order: 5,
      families: input['families'],
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: 'Add category' }));
    const dialog = await screen.findByRole('dialog', { name: 'New preset category' });
    await user.type(within(dialog).getByLabelText('Name'), 'Worship looks');
    await user.click(within(dialog).getByRole('checkbox', { name: 'Color' }));
    await user.click(within(dialog).getByRole('button', { name: 'Create category' }));
    await waitFor(() => expect(program.callsOf('presetCategory.create')).toHaveLength(1));
    expect(program.callsOf('presetCategory.create')[0]?.input).toEqual({
      name: 'Worship looks',
      families: ['Intensity', 'Color'],
    });
  });

  it('edits, moves and deletes a category from its tab menu', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('presetCategory.update', (input) => ({
      ...program.categories[2],
      name: input['name'],
      families: input['families'],
    }));
    program.on('presetCategory.reorder', () => program.categories);
    program.on('presetCategory.delete', (input) => ({
      categoryId: input['categoryId'],
      deleted: true,
      moved: 2,
      movedTo: input['moveTo'],
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    const colorTab = await screen.findByRole('tab', { name: /^Color/ });

    await rightClick(user, colorTab);
    await user.click(await screen.findByRole('menuitem', { name: 'Edit category…' }));
    let dialog = await screen.findByRole('dialog', { name: 'Category Color' });
    const name = within(dialog).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Colors');
    await user.click(within(dialog).getByRole('checkbox', { name: 'Intensity' }));
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(program.callsOf('presetCategory.update')).toHaveLength(1));
    expect(program.callsOf('presetCategory.update')[0]?.input).toEqual({
      categoryId: 'Color',
      name: 'Colors',
      families: ['Intensity', 'Color'],
    });

    await rightClick(user, colorTab);
    await user.click(await screen.findByRole('menuitem', { name: 'Move left' }));
    await waitFor(() => expect(program.callsOf('presetCategory.reorder')).toHaveLength(1));
    expect(program.callsOf('presetCategory.reorder')[0]?.input).toEqual({
      categoryIds: ['Intensity', 'Color', 'Position', 'Beam', 'All', 'Effects'],
    });

    // Color holds two presets: it asks where they go before deleting.
    await rightClick(user, colorTab);
    await user.click(await screen.findByRole('menuitem', { name: 'Delete category…' }));
    dialog = await screen.findByRole('dialog', { name: 'Delete category Color?' });
    expect(dialog).toHaveTextContent('The category holds 2 presets.');
    await user.selectOptions(within(dialog).getByLabelText('Move its presets to'), 'All');
    await user.click(within(dialog).getByRole('button', { name: 'Move presets and delete' }));
    await waitFor(() => expect(program.callsOf('presetCategory.delete')).toHaveLength(1));
    expect(program.callsOf('presetCategory.delete')[0]?.input).toEqual({
      categoryId: 'Color',
      moveTo: 'All',
    });
  });

  it('deletes an empty category without asking where to move presets', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('presetCategory.delete', (input) => ({
      categoryId: input['categoryId'],
      deleted: true,
      moved: 0,
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await rightClick(user, await screen.findByRole('tab', { name: /^Beam/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete category…' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('Move its presets to')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Delete category' }));
    await waitFor(() => expect(program.callsOf('presetCategory.delete')).toHaveLength(1));
    expect(program.callsOf('presetCategory.delete')[0]?.input).toEqual({ categoryId: 'Beam' });
  });

  it('shows custom categories as tabs and records into them with their own types', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.categories.push({
      id: 'Cmine',
      name: 'Worship',
      order: 5,
      families: ['Intensity', 'Color'],
    });
    program.presets.push(makePreset('Cmine', 1, 'Opening'));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Worship/ }));
    expect(screen.getByRole('button', { name: /Opening/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Record' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Category')).toHaveValue('Cmine');
    expect(within(dialog).getByRole('checkbox', { name: 'Intensity' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Color' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Position' })).not.toBeChecked();
    // Custom categories hold show presets only: no venue choice.
    expect(within(dialog).queryByLabelText('Stored in')).not.toBeInTheDocument();
  });

  it('does not let a programmer manage categories', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup(), role: 'programmer' });
    const tab = await screen.findByRole('tab', { name: /^Color/ });
    expect(screen.queryByRole('button', { name: 'Add category' })).not.toBeInTheDocument();
    await rightClick(user, tab);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('collects presets of a category that no longer exists in an Other tab', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.presets.push(makePreset('Cgone', 1, 'Stray', {}, 'venue'));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Other/ }));
    expect(screen.getByRole('button', { name: /Stray/ })).toBeInTheDocument();
  });
});
