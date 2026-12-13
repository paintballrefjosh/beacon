import { newId } from '@beacon/core';
import type { FixtureId } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { presetsPanel } from '../src/panels/presets.js';
import { fixtureSelection } from '../src/state/selection.js';
import { LONG_PRESS_MS } from '../src/ui/long-press.js';
import { FakeProgram, makeCue, makeCuelist, makePreset, renderProgram } from './program-helpers.js';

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
    makePreset('Position', 2, 'Choir', {
      [f]: { Pan: { kind: 'raw', value: 0.25 }, Tilt: { kind: 'raw', value: 0.75 } },
    }),
  ];
  return program;
}

/** Right-click a preset tile and pick Edit… from its menu. */
async function editTile(user: ReturnType<typeof userEvent.setup>, name: RegExp): Promise<void> {
  await user.pointer({ keys: '[MouseRight]', target: screen.getByRole('button', { name }) });
  await user.click(await screen.findByRole('menuitem', { name: /^Edit…/ }));
}

describe('Presets panel', () => {
  beforeEach(() => fixtureSelection.clear());

  it('groups presets by category tabs with counts and starts on the first filled one', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup() });
    await screen.findByRole('button', { name: /Full/ });
    expect(screen.getByRole('tab', { name: /^Intensity/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('tab', { name: /^Color/ })).toHaveTextContent('2');
    expect(screen.getByRole('tab', { name: /^Beam/ })).toHaveTextContent('0');
    expect(screen.getByRole('button', { name: /Full/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Warm/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /^Color/ }));
    expect(screen.getByRole('button', { name: /Warm/ })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /^Beam/ }));
    expect(screen.getByText('No Beam presets yet.')).toBeInTheDocument();
  });

  it('shows a color swatch for color presets and a scope badge on every tile', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup() });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    const warm = screen.getByRole('button', { name: /Warm/ });
    expect(within(warm).getByRole('img', { name: /Color #ff/i })).toBeInTheDocument();
    expect(within(warm).getByText('Show')).toBeInTheDocument();
    const blue = screen.getByRole('button', { name: /Blue/ });
    expect(within(blue).getByRole('img', { name: 'Color #0000ff' })).toBeInTheDocument();
    expect(within(blue).getByText('Venue')).toBeInTheDocument();
    // Intensity presets have no color to show, only a level bar.
    await user.click(screen.getByRole('tab', { name: /^Intensity/ }));
    const full = screen.getByRole('button', { name: /Full/ });
    expect(within(full).queryByRole('img', { name: /^Color/ })).toBeNull();
    expect(within(full).getByRole('img', { name: 'Intensity 100%' })).toBeInTheDocument();
  });

  it('previews position presets as a dot, and shows nothing for a preset with no values', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup() });
    await user.click(await screen.findByRole('tab', { name: /^Position/ }));
    const choir = screen.getByRole('button', { name: /Choir/ });
    const square = within(choir).getByRole('img', { name: 'Position: 1 pan/tilt target' });
    const dot = square.firstElementChild as HTMLElement;
    expect(dot.style.left).toBe('25%');
    expect(dot.style.top).toBe('25%');
    expect(within(screen.getByRole('button', { name: /Pulpit/ })).queryByRole('img')).toBeNull();
  });

  it('applies a tapped preset to the selected fixtures by reference', async () => {
    const user = userEvent.setup();
    const program = setup();
    fixtureSelection.set([f, 'fx-b']);
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: /Full/ }));
    await waitFor(() => expect(program.callsOf('programmer.applyPreset')).toHaveLength(1));
    expect(program.callsOf('programmer.applyPreset')[0]?.input).toEqual({
      presetId: program.presets[0]?.id,
      fixtureIds: [f, 'fx-b'],
    });
  });

  it('dims a preset with no values for the selected fixtures and does not apply it', async () => {
    const user = userEvent.setup();
    const program = setup();
    fixtureSelection.set(['fx-a']);
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    const full = await screen.findByRole('button', { name: /Full/ });
    expect(full).toHaveAttribute('aria-disabled', 'true');
    expect(full).toHaveAttribute('title', 'No values for the selected fixtures.');
    await user.click(full);
    await user.pointer({ keys: '[MouseRight]', target: full });
    expect(await screen.findByRole('menuitem', { name: /^Apply/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(program.callsOf('programmer.applyPreset')).toHaveLength(0);
  });

  it('greys the tiles out with nothing selected: a tap does nothing', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    const full = await screen.findByRole('button', { name: /Full/ });
    expect(full).toHaveAttribute('aria-disabled', 'true');
    await user.click(full);
    expect(full).toHaveAttribute('aria-pressed', 'false');
    expect(program.callsOf('programmer.applyPreset')).toHaveLength(0);
  });

  it('records the live output into a preset through the record dialog', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('preset.recordFromOutput', () => ({
      preset: makePreset('Color', 3, 'Sunset'),
      created: true,
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await user.click(screen.getByRole('button', { name: 'Record' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('Category')).toHaveValue('Color');
    await user.type(within(dialog).getByLabelText('Name (optional)'), 'Sunset');
    await user.click(within(dialog).getByRole('button', { name: 'Record preset' }));
    await waitFor(() => expect(program.callsOf('preset.recordFromOutput')).toHaveLength(1));
    // Nothing is selected, so it reads every fixture; the Color category ticks Color only.
    expect(program.callsOf('preset.recordFromOutput')[0]?.input).toMatchObject({
      category: 'Color',
      source: 'all',
      families: ['Color'],
      name: 'Sunset',
      merge: false,
      // Colors are recorded per fixture type by default.
      global: true,
    });
  });

  it('asks before recording over an existing preset number', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('preset.recordFromOutput', () => ({
      preset: makePreset('Color', 1, 'Warm'),
      created: false,
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await user.click(screen.getByRole('button', { name: 'Record' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Number'), '1');
    await user.click(within(dialog).getByRole('button', { name: 'Record preset' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/already exists/);
    expect(program.callsOf('preset.recordFromOutput')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Overwrite' }));
    await waitFor(() => expect(program.callsOf('preset.recordFromOutput')).toHaveLength(1));
    expect(program.callsOf('preset.recordFromOutput')[0]?.input).toMatchObject({ number: 1 });
  });

  it('leaves Apply and Record disabled, with a tooltip, without program.edit', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup(), role: 'operator' });
    await screen.findByRole('button', { name: /Full/ });
    const apply = screen.getByRole('button', { name: 'Apply' });
    const record = screen.getByRole('button', { name: 'Record' });
    expect(apply).toBeDisabled();
    expect(record).toBeDisabled();
    expect(apply.parentElement).toHaveAttribute('title', expect.stringMatching(/permission/));
    // Tapping a tile only marks it (with fixtures selected).
    act(() => fixtureSelection.set([f]));
    const full = screen.getByRole('button', { name: /Full/ });
    await user.click(full);
    expect(full).toHaveAttribute('aria-pressed', 'true');
    expect(apply).toBeDisabled();
  });

  it('renames and renumbers a preset from its menu', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await editTile(user, /Warm/);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Color preset, stored in the Show.');
    const name = within(dialog).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Warm white');
    const number = within(dialog).getByLabelText('Number');
    await user.clear(number);
    await user.type(number, '5');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(program.callsOf('preset.update')).toHaveLength(1));
    expect(program.callsOf('preset.update')[0]?.input).toEqual({
      presetId: program.presets[1]?.id,
      name: 'Warm white',
      number: 5,
    });
  });

  it('tells how many cues use a preset before deleting it, and reports what was left behind', async () => {
    const user = userEvent.setup();
    const program = setup();
    const warm = program.presets[1];
    program.cuelists = [
      makeCuelist(1, 'Set', (id) => [
        makeCue(id, '1', {
          values: { [f]: { ColorAdd_R: { kind: 'preset', presetId: warm?.id as never } } },
        }),
        makeCue(id, '2', { values: { [f]: { Dimmer: { kind: 'raw', value: 1 } } } }),
      ]),
    ];
    program.on('preset.delete', (input) => ({
      presetId: input['presetId'],
      deleted: true,
      mode: input['mode'],
      references: { cues: 1, cuelists: 1, entries: 1 },
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await editTile(user, /Warm/);
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }),
    );

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Used by 1 cue (in 1 cuelist(s)).')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('preset.delete')).toHaveLength(1));
    expect(program.callsOf('preset.delete')[0]?.input).toEqual({
      presetId: warm?.id,
      mode: 'plain',
    });
    // The references were left dangling: say so, as a warning.
    expect(
      await screen.findByText('Deleted preset Warm. 1 cues in 1 cuelists still point at it.'),
    ).toBeInTheDocument();
  });

  it('offers an unlink delete mode that replaces references with values', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('preset.delete', (input) => ({
      presetId: input['presetId'],
      deleted: true,
      mode: 'unlink',
      references: { cues: 2, cuelists: 1, entries: 5 },
    }));
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    await editTile(user, /Blue/);
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('No cue uses this preset.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: /Unlink first/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(program.callsOf('preset.delete')).toHaveLength(1));
    expect(program.callsOf('preset.delete')[0]?.input).toEqual({
      presetId: program.presets[2]?.id,
      mode: 'unlink',
    });
    expect(
      await screen.findByText('Deleted preset Blue. Unlinked 5 values in 2 cues (1 cuelists).'),
    ).toBeInTheDocument();
  });

  it('has no Edit tiles button, and no menu for someone who cannot program', async () => {
    const user = userEvent.setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup(), role: 'operator' });
    await user.click(await screen.findByRole('tab', { name: /^Color/ }));
    expect(screen.queryByRole('button', { name: 'Edit tiles' })).not.toBeInTheDocument();
    await user.pointer({
      keys: '[MouseRight]',
      target: screen.getByRole('button', { name: /Warm/ }),
    });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('has no Edit tiles button for someone who can program either', async () => {
    renderProgram(<PresetsPanel {...panelProps} />, { program: setup() });
    await screen.findByRole('tab', { name: /^Color/ });
    expect(screen.queryByRole('button', { name: 'Edit tiles' })).not.toBeInTheDocument();
  });

  it('Apply in the tile menu says why it cannot run, then applies the preset', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<PresetsPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: /Full/ });
    const full = screen.getByRole('button', { name: /Full/ });
    await user.pointer({ keys: '[MouseRight]', target: full });
    let apply = await screen.findByRole('menuitem', { name: 'Apply' });
    // No fixtures are selected.
    expect(apply).toHaveAttribute('aria-disabled', 'true');
    expect(apply).toHaveAttribute('title', 'Select fixtures first, then apply the preset.');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    fixtureSelection.set([f]);
    await user.pointer({ keys: '[MouseRight]', target: full });
    apply = await screen.findByRole('menuitem', { name: 'Apply' });
    await waitFor(() => expect(apply).not.toHaveAttribute('aria-disabled'));
    await user.click(apply);
    await waitFor(() => expect(program.callsOf('programmer.applyPreset')).toHaveLength(1));
    expect(program.callsOf('programmer.applyPreset')[0]?.input).toEqual({
      presetId: program.presets[0]?.id,
      fixtureIds: [f],
    });
  });

  it('a long press on a tile opens the menu and does not apply or pick it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderProgram(<PresetsPanel {...panelProps} />, { program: setup() });
      const full = await screen.findByRole('button', { name: /Full/ });
      fireEvent.pointerDown(full, {
        pointerType: 'touch',
        isPrimary: true,
        clientX: 4,
        clientY: 4,
      });
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_MS + 10);
      });
      expect(await screen.findByRole('menu', { name: 'Preset Full' })).toBeInTheDocument();
      fireEvent.pointerUp(full, { pointerType: 'touch' });
      fireEvent.click(full);
      expect(full).toHaveAttribute('aria-pressed', 'false');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Presets panel: what is set on the selected fixtures', () => {
  beforeEach(() => fixtureSelection.clear());

  it('marks the presets the edit target uses for a selected fixture, and underlines their tabs', async () => {
    const user = userEvent.setup();
    const program = setup();
    const warm = program.presets.find((p) => p.name === 'Warm');
    program.programmer.values = {
      [f]: { Preset_Color: { kind: 'preset', presetId: warm?.id ?? '' } },
    } as never;
    const TabMark = presetsPanel.tabMark;
    if (!TabMark) throw new Error('the Presets panel has no tab mark');
    renderProgram(
      <>
        <TabMark>
          <span>Presets</span>
        </TabMark>
        <PresetsPanel {...panelProps} />
      </>,
      { program },
    );
    await screen.findByRole('button', { name: /Full/ });
    // Nothing selected: nothing marked.
    const marked = () => document.querySelectorAll('[data-set="true"]');
    expect(marked()).toHaveLength(0);

    act(() => fixtureSelection.set([f]));
    await waitFor(() =>
      expect(
        within(screen.getByRole('tab', { name: /^Color/ })).getByText('Color'),
      ).toHaveAttribute('data-set', 'true'),
    );
    expect(screen.getByRole('tab', { name: /^Intensity/ }).querySelector('[data-set]')).toBeNull();
    // The panel's own tab (Presets) is underlined too.
    expect(screen.getByText('Presets').parentElement).toHaveAttribute('data-set', 'true');

    await user.click(screen.getByRole('tab', { name: /^Color/ }));
    expect(screen.getByRole('button', { name: /Warm/ })).toHaveAttribute('data-assigned', 'true');
    expect(screen.getByRole('button', { name: /Blue/ })).not.toHaveAttribute('data-assigned');

    act(() => fixtureSelection.clear());
    await waitFor(() => expect(marked()).toHaveLength(0));
    expect(screen.getByRole('button', { name: /Warm/ })).not.toHaveAttribute('data-assigned');
  });
});
