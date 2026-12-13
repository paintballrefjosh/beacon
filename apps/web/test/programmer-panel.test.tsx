import { fixtureProfileSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfile, FixtureProfileId } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { LiveView } from '../src/panels/live-view.js';
import { programmerPanel } from '../src/panels/programmer.js';
import { cueClipboard } from '../src/state/cue-clipboard.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { editTarget } from '../src/state/edit-target.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, makeCue, makeCuelist, makePreset, renderProgram } from './program-helpers.js';
import { makeFixture } from './rig-fixtures.js';

const ProgrammerPanel = programmerPanel.component;
const panelProps = {} as PanelProps;

function profile(
  model: string,
  channels: { attribute: string; name?: string; capabilities?: unknown[] }[],
) {
  return fixtureProfileSchema.parse({
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model,
    shortName: model,
    source: 'user',
    wheels: [
      { id: 'cw', name: 'Color', kind: 'color', slots: [{ name: 'Red', color: '#ff0000' }] },
    ],
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: 'Std',
        footprint: channels.length,
        channels: channels.map((c, offset) => ({ offset, ...c })),
      },
    ],
  });
}

const par = profile(
  'Par',
  ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((attribute) => ({ attribute })),
);
const mover = profile('Spot', [
  { attribute: 'Pan' },
  { attribute: 'Tilt' },
  { attribute: 'Dimmer' },
  {
    attribute: 'Color1',
    capabilities: [
      {
        id: 'red',
        name: 'Red slot',
        kind: 'slot',
        dmxFrom: 0,
        dmxTo: 9,
        wheelId: 'cw',
        slotIndex: 0,
      },
      { id: 'open', name: 'Open slot', kind: 'open', dmxFrom: 10, dmxTo: 19 },
    ],
  },
  {
    attribute: 'Shutter1Strobe',
    name: 'Strobe',
    capabilities: [
      { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
      { id: 'strobe', name: 'Strobe slow to fast', kind: 'strobe', dmxFrom: 10, dmxTo: 255 },
    ],
  },
  {
    attribute: 'Gobo1',
    capabilities: [{ id: 'gobo3', name: 'Gobo 3', kind: 'slot', dmxFrom: 20, dmxTo: 29 }],
  },
]);

interface Rig {
  program: FakeProgram;
  par1: Fixture;
  par2: Fixture;
  mover1: Fixture;
}

function setup(): Rig {
  const program = new FakeProgram();
  const profiles: FixtureProfile[] = [par, mover];
  program.rig.profiles = profiles;
  const par1 = makeFixture(par, 1);
  const par2 = makeFixture(par, 2);
  const mover1 = makeFixture(mover, 3);
  program.rig.fixtures = [par1, par2, mover1];
  program.cuelists = [
    makeCuelist(1, 'Worship Set', (id) => [
      makeCue(id, '1', { name: 'Intro' }),
      makeCue(id, '2', { name: 'Song' }),
    ]),
  ];
  return { program, par1, par2, mover1 };
}

/** A pointer event with coordinates (jsdom has no layout: the track is 200 px wide). */
function pointer(element: Element, type: string, x: number, y = 0) {
  fireEvent(element, new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
}
function layoutTrack(element: Element, width = 200, height = 200) {
  element.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0 }) as DOMRect;
}

beforeEach(() => {
  fixtureSelection.clear();
  cueFocus.clear();
});

describe('Programmer panel: selection and sections', () => {
  it('shows every control greyed out without a selection', async () => {
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: setup().program });
    expect(await screen.findByText('0 fixtures selected')).toBeInTheDocument();
    // The controls are there, but out of reach.
    const intensity = await screen.findByRole('region', { name: 'Intensity' });
    expect(intensity.closest('[data-idle="true"]')).not.toBeNull();
    expect(intensity.closest('[inert]')).not.toBeNull();
    expect(screen.getByRole('region', { name: 'Color' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Position' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Beam' })).toBeInTheDocument();
  });

  it('marks the Fixture Controls tab when a selected fixture holds a value', async () => {
    const rig = setup();
    const TabMark = programmerPanel.tabMark;
    if (!TabMark) throw new Error('Fixture Controls has no tab mark');
    rig.program.programmer.values = {
      [rig.par1.id]: { Dimmer: { kind: 'raw', value: 0.5 } },
    } as never;
    renderProgram(
      <TabMark>
        <span>Fixture Controls</span>
      </TabMark>,
      { program: rig.program },
    );
    const label = (await screen.findByText('Fixture Controls')).parentElement;
    expect(label).not.toHaveAttribute('data-set');
    act(() => fixtureSelection.set([rig.par2.id]));
    expect(label).not.toHaveAttribute('data-set');
    act(() => fixtureSelection.set([rig.par1.id]));
    await waitFor(() => expect(label).toHaveAttribute('data-set', 'true'));
  });

  it('shows only the sections the selected profiles have', async () => {
    const rig = setup();
    fixtureSelection.set([rig.par1.id, rig.par2.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    expect(await screen.findByRole('region', { name: 'Intensity' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Color' })).toBeInTheDocument();
    expect(screen.getByText('2 fixtures selected')).toBeInTheDocument();
    expect(screen.getByText('Fixture 1, Fixture 2')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Position' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Beam' })).toBeNull();
    // Adding a mover brings position and beam.
    act(() => fixtureSelection.add([rig.mover1.id]));
    expect(await screen.findByRole('region', { name: 'Position' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Beam' })).toBeInTheDocument();
    expect(screen.getByText('3 fixtures selected')).toBeInTheDocument();
  });

  it('disables every control for an actor that cannot edit the programmer', async () => {
    const rig = setup();
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program, role: 'operator' });
    await screen.findByRole('region', { name: 'Intensity' });
    expect(screen.getByRole('button', { name: 'Intensity full' })).toBeDisabled();
    expect(screen.getByRole('slider', { name: 'Intensity' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});

describe('Programmer panel: intensity', () => {
  it('throttles a dragged fader to a few commands and ends on the final value', async () => {
    const rig = setup();
    fixtureSelection.set([rig.par1.id, rig.par2.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const fader = await screen.findByRole('slider', { name: 'Intensity' });
    layoutTrack(fader);
    const started = Date.now();
    pointer(fader, 'pointerdown', 20);
    for (let x = 21; x <= 160; x++) pointer(fader, 'pointermove', x);
    const elapsed = Date.now() - started;
    // Optimistic: the fader and readout show the new value before any server answer.
    expect(fader).toHaveAttribute('aria-valuenow', '80');
    expect(screen.getByRole('textbox', { name: 'Intensity in percent' })).toHaveValue('80');
    pointer(fader, 'pointerup', 160);
    await waitFor(() =>
      expect(rig.program.callsOf('programmer.setIntensity').length).toBeGreaterThan(1),
    );
    const calls = rig.program.callsOf('programmer.setIntensity');
    // 140 moves in a burst became a handful of commands, the last at the final position.
    // At most one command per ~33 ms (plus the first and the final flush).
    expect(calls.length).toBeLessThanOrEqual(elapsed / 33 + 3);
    expect(calls.length).toBeLessThan(40);
    expect(calls[0]?.input).toEqual({ fixtureIds: [rig.par1.id, rig.par2.id], level: 0.1 });
    expect(calls.at(-1)?.input).toEqual({ fixtureIds: [rig.par1.id, rig.par2.id], level: 0.8 });
  });

  it('quick buttons set exact levels and relative steps', async () => {
    const user = userEvent.setup();
    const rig = setup();
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    await user.click(screen.getByRole('button', { name: 'Intensity full' }));
    await user.click(screen.getByRole('button', { name: 'Intensity 25 percent' }));
    await user.click(screen.getByRole('button', { name: 'Intensity minus 10 percent' }));
    await waitFor(() => expect(rig.program.calls).toHaveLength(3));
    expect(rig.program.callsOf('programmer.setIntensity').map((c) => c.input['level'])).toEqual([
      1, 0.25,
    ]);
    expect(rig.program.callsOf('programmer.setAttribute')[0]?.input).toEqual({
      fixtureIds: [rig.par1.id],
      attribute: 'Dimmer',
      value: { kind: 'relative', delta: -0.1 },
    });
  });

  describe('typed intensity', () => {
    const field = () => screen.getByRole('textbox', { name: 'Intensity in percent' });
    const levels = (rig: ReturnType<typeof setup>) =>
      rig.program.callsOf('programmer.setIntensity').map((c) => c.input['level']);

    async function open(held?: number[]) {
      const user = userEvent.setup();
      const rig = setup();
      const ids = [rig.par1.id, rig.par2.id];
      if (held) {
        rig.program.programmer = {
          ...rig.program.programmer,
          values: Object.fromEntries(
            ids.map((id, i) => [id, { Dimmer: { kind: 'raw', value: held[i] ?? held[0] ?? 0 } }]),
          ),
        };
      }
      fixtureSelection.set(ids);
      renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
      await screen.findByRole('region', { name: 'Intensity' });
      return { user, rig };
    }

    it('is blank with a dash when nothing is set', async () => {
      await open();
      expect(field()).toHaveValue('');
      expect(field()).toHaveAttribute('placeholder', '—');
    });

    it('shows the programmed level, and a mixed placeholder for different levels', async () => {
      await open([0.6]);
      await waitFor(() => expect(field()).toHaveValue('60'));
    });

    it('is blank with a mixed placeholder when the levels differ', async () => {
      await open([0.2, 0.8]);
      await waitFor(() => expect(field()).toHaveAttribute('placeholder', 'mixed'));
      expect(field()).toHaveValue('');
    });

    it('applies on Enter and on blur, not on every keystroke, and sits right of the quick levels', async () => {
      const { user, rig } = await open();
      await user.click(field());
      await user.keyboard('4');
      await user.keyboard('2');
      expect(levels(rig)).toEqual([]);
      await user.keyboard('{Enter}');
      await waitFor(() => expect(levels(rig)).toEqual([0.42]));
      expect(rig.program.callsOf('programmer.setIntensity')[0]?.input).toEqual({
        fixtureIds: [rig.par1.id, rig.par2.id],
        level: 0.42,
      });
      await user.clear(field());
      await user.type(field(), '75');
      await user.tab();
      await waitFor(() => expect(levels(rig)).toEqual([0.42, 0.75]));
      // The field is on the row of the quick levels.
      const row = screen.getByRole('group', { name: 'Quick intensity levels' });
      expect(row).toContainElement(field());
    });

    it('clamps, accepts a percent sign, and reverts on invalid text or Escape', async () => {
      const { user, rig } = await open([0.6]);
      await waitFor(() => expect(field()).toHaveValue('60'));
      await user.clear(field());
      await user.type(field(), '250{Enter}');
      await waitFor(() => expect(levels(rig)).toEqual([1]));
      await user.clear(field());
      await user.type(field(), '-5{Enter}');
      await waitFor(() => expect(levels(rig)).toEqual([1, 0]));
      await user.clear(field());
      await user.type(field(), '30 %{Enter}');
      await waitFor(() => expect(levels(rig)).toEqual([1, 0, 0.3]));

      const before = levels(rig).length;
      await user.clear(field());
      await user.type(field(), 'abc{Enter}');
      expect(levels(rig)).toHaveLength(before);
      await user.clear(field());
      await user.type(field(), '{Enter}');
      expect(levels(rig)).toHaveLength(before);
      await user.clear(field());
      await user.type(field(), '90{Escape}');
      expect(levels(rig)).toHaveLength(before);
      await waitFor(() => expect(field()).not.toHaveValue('90'));
    });

    it('is disabled for an actor that cannot edit the programmer', async () => {
      const rig = setup();
      fixtureSelection.set([rig.par1.id]);
      renderProgram(<ProgrammerPanel {...panelProps} />, {
        program: rig.program,
        role: 'operator',
      });
      await screen.findByRole('region', { name: 'Intensity' });
      expect(field()).toBeDisabled();
    });
  });

  it('marks programmed intensity as active and releases just that attribute', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = {
      ...rig.program.programmer,
      values: {
        [rig.par1.id]: {
          Dimmer: { kind: 'raw', value: 0.6 },
          ColorAdd_R: { kind: 'raw', value: 1 },
        },
        [rig.par2.id]: {
          Dimmer: { kind: 'raw', value: 0.6 },
          ColorAdd_R: { kind: 'raw', value: 1 },
        },
      },
    };
    fixtureSelection.set([rig.par1.id, rig.par2.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const section = await screen.findByRole('region', { name: 'Intensity' });
    await waitFor(() => expect(section).toHaveAttribute('data-active', 'true'));
    expect(within(section).getByText('In Live')).toBeInTheDocument();
    expect(within(section).getByRole('textbox', { name: 'Intensity in percent' })).toHaveValue(
      '60',
    );
    expect(screen.getByRole('region', { name: 'Color' })).toHaveAttribute('data-active', 'true');

    await user.click(within(section).getByRole('button', { name: /Release Intensity/ }));
    // The server only clears everything, so the color is put back.
    await waitFor(() => expect(rig.program.callsOf('programmer.setAttribute')).toHaveLength(1));
    expect(rig.program.calls.map((c) => c.name)).toEqual([
      'programmer.clear',
      'programmer.setAttribute',
    ]);
    expect(rig.program.callsOf('programmer.setAttribute')[0]?.input).toEqual({
      fixtureIds: [rig.par1.id, rig.par2.id],
      attribute: 'ColorAdd_R',
      value: { kind: 'raw', value: 1 },
    });
  });
});

describe('Programmer panel: color', () => {
  it('shows the color the held channel values make, and a preset reference', async () => {
    // Channel levels are linear light, shown as sRGB: 50 % is #bc, as the 2D plan shows it.
    const rig = setup();
    const purple = makePreset('Color', 1, 'Purple', {});
    purple.values.byProfile = {
      [par.id]: {
        ColorAdd_R: { kind: 'raw', value: 0.5 },
        ColorAdd_G: { kind: 'raw', value: 0 },
        ColorAdd_B: { kind: 'raw', value: 1 },
      },
    };
    rig.program.presets = [purple];
    rig.program.programmer = {
      ...rig.program.programmer,
      values: {
        [rig.par1.id]: {
          ColorAdd_R: { kind: 'raw', value: 1 },
          ColorAdd_G: { kind: 'raw', value: 0.5 },
          ColorAdd_B: { kind: 'raw', value: 0 },
        },
        [rig.par2.id]: { Preset_Color: { kind: 'preset', presetId: purple.id } },
      },
    };
    fixtureSelection.set([rig.par1.id]);
    const view = renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const section = await screen.findByRole('region', { name: 'Color' });
    await waitFor(() => expect(section).toHaveAttribute('data-active', 'true'));
    await waitFor(() => expect(screen.getByLabelText('Hex color')).toHaveValue('#ffbc00'));
    view.unmount();

    fixtureSelection.set([rig.par2.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await waitFor(() => expect(screen.getByLabelText('Hex color')).toHaveValue('#bc00ff'));
  });

  it('sends a linear color intent for swatches, RGB inputs and the white boost', async () => {
    const user = userEvent.setup();
    const rig = setup();
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByRole('region', { name: 'Color' });
    await user.click(screen.getByRole('button', { name: 'Red' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setColor')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setColor')[0]?.input).toEqual({
      fixtureIds: [rig.par1.id],
      color: { r: 1, g: 0, b: 0, whiteBoost: false },
    });

    const green = screen.getByLabelText('G (0 to 255)');
    await user.clear(green);
    await user.type(green, '255');
    await waitFor(() => {
      const last = rig.program.callsOf('programmer.setColor').at(-1)?.input as {
        color: { r: number; g: number };
      };
      expect(last.color.g).toBe(1);
    });
    expect(screen.getByLabelText('Hex color')).toHaveValue('#ffff00');

    await user.click(screen.getByRole('checkbox', { name: 'White boost' }));
    await waitFor(() => {
      const last = rig.program.callsOf('programmer.setColor').at(-1)?.input as {
        color: { whiteBoost: boolean };
      };
      expect(last.color.whiteBoost).toBe(true);
    });
  });

  it('picks hue and saturation on the wheel', async () => {
    const rig = setup();
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const wheel = await screen.findByRole('application', { name: /Color wheel/ });
    layoutTrack(wheel, 200, 200);
    // Right of centre, full radius: hue 90 (between yellow and green), saturation 1.
    pointer(wheel, 'pointerdown', 200, 100);
    pointer(wheel, 'pointerup', 200, 100);
    await waitFor(() =>
      expect(rig.program.callsOf('programmer.setColor').length).toBeGreaterThan(0),
    );
    const color = (
      rig.program.callsOf('programmer.setColor').at(-1)?.input as {
        color: { r: number; g: number; b: number };
      }
    ).color;
    expect(color.b).toBeCloseTo(0, 5);
    expect(color.g).toBeGreaterThan(color.r);
    expect(color.g).toBeGreaterThan(0.9);
  });

  it('shows the color wheel slots of the profile and sends them as capabilities', async () => {
    const user = userEvent.setup();
    const rig = setup();
    fixtureSelection.set([rig.mover1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const slots = await screen.findByRole('group', { name: 'Color1 wheel slots' });
    await user.click(within(slots).getByRole('button', { name: 'Red slot' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setAttribute')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setAttribute')[0]?.input).toEqual({
      fixtureIds: [rig.mover1.id],
      attribute: 'Color1',
      value: { kind: 'capability', id: 'red' },
    });
  });
});

describe('Programmer panel: position and beam', () => {
  it('drives pan and tilt from the pad, with a fine mode and a centre button', async () => {
    const user = userEvent.setup();
    const rig = setup();
    fixtureSelection.set([rig.par1.id, rig.mover1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const pad = await screen.findByRole('application', { name: 'Pan and tilt pad' });
    layoutTrack(pad, 200, 200);
    // Top-right corner: pan 1, tilt 1 (up is more tilt). Only the mover has pan/tilt.
    pointer(pad, 'pointerdown', 200, 0);
    pointer(pad, 'pointerup', 200, 0);
    await waitFor(() =>
      expect(rig.program.callsOf('programmer.setAttribute').length).toBeGreaterThanOrEqual(2),
    );
    const sets = rig.program.callsOf('programmer.setAttribute').map((c) => c.input);
    expect(sets).toContainEqual({
      fixtureIds: [rig.mover1.id],
      attribute: 'Pan',
      value: { kind: 'raw', value: 1 },
    });
    expect(sets).toContainEqual({
      fixtureIds: [rig.mover1.id],
      attribute: 'Tilt',
      value: { kind: 'raw', value: 1 },
    });
    expect(screen.getByLabelText('Pan and tilt')).toHaveTextContent('Pan 100%, tilt 100%');

    await user.click(screen.getByRole('button', { name: 'Centre' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Pan and tilt')).toHaveTextContent('Pan 50%, tilt 50%'),
    );
    expect(rig.program.callsOf('programmer.setAttribute').at(-1)?.input).toMatchObject({
      attribute: 'Tilt',
      value: { kind: 'raw', value: 0.5 },
    });

    // Fine mode: arrow keys nudge by 0.1 % instead of 1 %.
    await user.click(screen.getByRole('checkbox', { name: 'Fine' }));
    pad.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() =>
      expect(screen.getByLabelText('Pan and tilt')).toHaveTextContent('Pan 50%, tilt 50%'),
    );
    const pans = rig.program
      .callsOf('programmer.setAttribute')
      .filter((c) => c.input['attribute'] === 'Pan');
    expect((pans.at(-1)?.input['value'] as { value: number }).value).toBeCloseTo(0.501, 3);
  });

  it('drops the optimistic pad position as soon as the programmer is cleared', async () => {
    const rig = setup();
    fixtureSelection.set([rig.mover1.id]);
    const { socket } = renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const pad = await screen.findByRole('application', { name: 'Pan and tilt pad' });
    layoutTrack(pad, 200, 200);
    pointer(pad, 'pointerdown', 200, 0);
    pointer(pad, 'pointerup', 200, 0);
    expect(screen.getByLabelText('Pan and tilt')).toHaveTextContent('Pan 100%, tilt 100%');
    // The server confirms: the programmer holds pan and tilt at 1.
    act(() =>
      socket.emit('programmer', {
        ...rig.program.programmer,
        values: {
          [rig.mover1.id]: {
            Pan: { kind: 'raw', value: 1 },
            Tilt: { kind: 'raw', value: 1 },
          },
        },
      }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText('Pan and tilt')).toHaveTextContent('Pan 100%, tilt 100%'),
    );
    // Clear: the server's buffer is empty. The pad must not keep showing 100 % for ~900 ms.
    act(() => socket.emit('programmer', { ...rig.program.programmer, values: {} }));
    await waitFor(
      () => expect(screen.getByLabelText('Pan and tilt')).toHaveTextContent('Pan 50%, tilt 50%'),
      { timeout: 300 },
    );
  });

  it('offers capability buttons from the profile and a range fader for ranged ones', async () => {
    const user = userEvent.setup();
    const rig = setup();
    fixtureSelection.set([rig.mover1.id]);
    const { socket } = renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const strobe = await screen.findByRole('group', { name: 'Shutter1Strobe functions' });
    await user.click(within(strobe).getByRole('button', { name: 'Strobe slow to fast' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setAttribute')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setAttribute')[0]?.input).toEqual({
      fixtureIds: [rig.mover1.id],
      attribute: 'Shutter1Strobe',
      value: { kind: 'capability', id: 'strobe' },
    });
    const gobo = screen.getByRole('group', { name: 'Gobo1 functions' });
    await user.click(within(gobo).getByRole('button', { name: 'Gobo 3' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setAttribute')).toHaveLength(2));
    expect(rig.program.callsOf('programmer.setAttribute')[1]?.input).toMatchObject({
      attribute: 'Gobo1',
      value: { kind: 'capability', id: 'gobo3' },
    });

    // Once the programmer holds the strobe capability it is pressed and its range is adjustable.
    expect(
      screen.queryByRole('slider', { name: 'Position within Strobe slow to fast' }),
    ).toBeNull();
    act(() =>
      socket.emit('programmer', {
        ...rig.program.programmer,
        values: {
          [rig.mover1.id]: { Shutter1Strobe: { kind: 'capability', id: 'strobe', value: 0.3 } },
        },
      }),
    );
    const pressed = await within(strobe).findByRole('button', { name: 'Strobe slow to fast' });
    await waitFor(() => expect(pressed).toHaveAttribute('aria-pressed', 'true'));
    const range = screen.getByRole('slider', { name: 'Position within Strobe slow to fast' });
    await waitFor(() => expect(range).toHaveAttribute('aria-valuenow', '30'), { timeout: 3000 });
    range.focus();
    await user.keyboard('{ArrowUp}');
    await waitFor(() => expect(rig.program.callsOf('programmer.setAttribute')).toHaveLength(3));
    expect(rig.program.callsOf('programmer.setAttribute')[2]?.input).toMatchObject({
      attribute: 'Shutter1Strobe',
      value: { kind: 'capability', id: 'strobe', value: 0.31 },
    });
  });
});

describe('Programmer panel: no console buttons, blind exit', () => {
  it('has no step, highlight, deselect, mode, fade or clear buttons and no edit-target banner', async () => {
    const rig = setup();
    rig.program.programmer = {
      ...rig.program.programmer,
      values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 1 } } },
    };
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    for (const name of [/^Prev/, /^Next/, 'Highlight', 'Deselect', 'Live', 'Blind', 'Clear']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByLabelText('Fade time for Clear')).toBeNull();
    expect(screen.queryByTestId('edit-target-banner')).toBeNull();
    expect(screen.queryByText('BLIND')).toBeNull();
    for (const name of [/^Record/, /^Update cue/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.getByTestId('edits-to')).toHaveTextContent('→ Live');
  });

  it('shows the stepping label the programmer pushes', async () => {
    const rig = setup();
    fixtureSelection.set([rig.par1.id, rig.par2.id]);
    const { socket } = renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await waitFor(() => expect(socket.handlers.get('programmer')?.size).toBe(1));
    act(() =>
      socket.emit('programmer', {
        ...rig.program.programmer,
        selection: [rig.par2.id],
        stepping: { index: 1, total: 2 },
      }),
    );
    expect((await screen.findAllByText('Fixture 2 of 2')).length).toBeGreaterThan(0);
  });

  it('shows a blind banner with a way out and Clear, and nothing that records into a cue or preset', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = {
      ...rig.program.programmer,
      mode: 'blind',
      values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 1 } } },
    };
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    expect(await screen.findByText('BLIND')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Blind target' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Commit/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.clear')).toHaveLength(1));
  });

  it('leaves blind only when the banner button is pressed', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, mode: 'blind' };
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByText('BLIND');
    // Nothing switches the mode behind the user's back.
    expect(rig.program.callsOf('programmer.setMode')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Go live' }));
    expect(rig.program.callsOf('programmer.setMode').at(-1)?.input).toEqual({ mode: 'live' });
  });
});

describe('Live tab: no recording, Copy to the cue clipboard', () => {
  function liveSetup() {
    const rig = setup();
    rig.program.programmer = {
      ...rig.program.programmer,
      values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 1 } } },
    };
    fixtureSelection.set([rig.par1.id]);
    return rig;
  }

  it('has Clear and Copy but no Record or Update cue', async () => {
    const rig = liveSetup();
    renderProgram(<LiveView />, { program: rig.program });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Clear' })).toBeEnabled();
    for (const name of [/^Record/, /^Update cue/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('disables Copy when Live is empty', async () => {
    const rig = setup();
    renderProgram(<LiveView />, { program: rig.program });
    expect(await screen.findByRole('button', { name: 'Copy' })).toBeDisabled();
  });

  it('Copy puts the values on the cue clipboard as a Live clip and says so', async () => {
    const user = userEvent.setup();
    const rig = liveSetup();
    renderProgram(<LiveView />, { program: rig.program });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByText('Copied 1 value from Live')).toBeInTheDocument();
    const clip = cueClipboard.get('user-admin');
    expect(clip?.live).toBe(true);
    expect(clip?.cues[0]?.cue.values[rig.par1.id as never]).toEqual({
      Dimmer: { kind: 'raw', value: 1 },
    });
    // Live keeps its values.
    expect(rig.program.callsOf('programmer.clear')).toHaveLength(0);
  });
});

describe('Programmer panel: mouse wheel, arrow keys and Fan', () => {
  const wheel = (init: WheelEventInit) =>
    new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });

  it('arrow keys nudge the intensity of every selected fixture by 1 %, Shift 0.1 %, Ctrl 10 %', async () => {
    const rig = setup();
    fixtureSelection.set([rig.par1.id, rig.par2.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const fader = await screen.findByRole('slider', { name: 'Intensity' });
    fader.focus();
    fireEvent.keyDown(fader, { key: 'ArrowUp' });
    fireEvent.keyDown(fader, { key: 'ArrowUp', shiftKey: true });
    fireEvent.keyDown(fader, { key: 'ArrowUp', ctrlKey: true });
    await waitFor(() => expect(rig.program.callsOf('programmer.setIntensity')).toHaveLength(3));
    const levels = rig.program.callsOf('programmer.setIntensity').map((c) => c.input['level']);
    expect(levels).toEqual([0.01, 0.011, 0.111]);
    expect(rig.program.callsOf('programmer.setIntensity')[0]?.input['fixtureIds']).toEqual([
      rig.par1.id,
      rig.par2.id,
    ]);
    expect(fader).toHaveAttribute('aria-valuenow', '11.1');
  });

  it('the wheel nudges only the focused fader and leaves page scrolling alone otherwise', async () => {
    const rig = setup();
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const fader = await screen.findByRole('slider', { name: 'Intensity' });
    const passing = wheel({ deltaY: -100 });
    fader.dispatchEvent(passing);
    expect(passing.defaultPrevented).toBe(false);
    expect(rig.program.callsOf('programmer.setIntensity')).toHaveLength(0);
    act(() => fader.focus());
    const nudge = wheel({ deltaY: -100 });
    fader.dispatchEvent(nudge);
    expect(nudge.defaultPrevented).toBe(true);
    await waitFor(() => expect(rig.program.callsOf('programmer.setIntensity')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setIntensity')[0]?.input['level']).toBe(0.01);
  });

  it('arrow keys on the pad nudge pan and tilt by a degree of the profiles travel', async () => {
    const rig = setup();
    const heads = fixtureProfileSchema.parse({
      id: newId<FixtureProfileId>(),
      manufacturer: 'Acme',
      model: 'Head',
      shortName: 'Head',
      source: 'user',
      physical: { panRangeDeg: 540, tiltRangeDeg: 270 },
      modes: [
        {
          id: newId<FixtureModeId>(),
          name: 'Std',
          footprint: 2,
          channels: [
            { offset: 0, attribute: 'Pan' },
            { offset: 1, attribute: 'Tilt' },
          ],
        },
      ],
    });
    rig.program.rig.profiles = [heads];
    const head = makeFixture(heads, 1);
    rig.program.rig.fixtures = [head];
    fixtureSelection.set([head.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const pad = await screen.findByRole('application', { name: 'Pan and tilt pad' });
    pad.focus();
    // Pan right and tilt up by one degree each.
    fireEvent.keyDown(pad, { key: 'ArrowRight' });
    fireEvent.keyDown(pad, { key: 'ArrowUp' });
    // Each nudge sends both axes.
    await waitFor(() => expect(rig.program.callsOf('programmer.setAttribute')).toHaveLength(4));
    const set = (attribute: string) =>
      rig.program
        .callsOf('programmer.setAttribute')
        .filter((c) => c.input['attribute'] === attribute)
        .at(-1)?.input['value'] as { value: number };
    expect(set('Pan').value).toBeCloseTo(0.5 + 1 / 540, 4);
    expect(set('Tilt').value).toBeCloseTo(0.5 + 1 / 270, 4);
  });

  it('the Fan button needs two fixtures, then opens the Fan dialog for the selection', async () => {
    const user = userEvent.setup();
    const rig = setup();
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const fan = await screen.findByRole('button', { name: 'Fan…' });
    expect(fan).toBeDisabled();
    act(() => fixtureSelection.add([rig.par2.id]));
    await waitFor(() => expect(fan).toBeEnabled());
    await user.click(fan);
    const dialog = await screen.findByRole('dialog', { name: 'Fan' });
    await user.click(within(dialog).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setValues')).toHaveLength(1));
  });
});

describe('Programmer panel: Ctrl+Z', () => {
  it('undoes a change to the cue being edited, also with focus on the fader', async () => {
    const rig = setup();
    rig.program.on('undo', () => ({ entries: [{ summary: 'Edit cue values' }], applied: 1 }));
    const list = rig.program.cuelists[0];
    const cue = list?.cues[0];
    act(() => {
      fixtureSelection.set([rig.par1.id]);
      editTarget.setCues(list?.id ?? '', [cue?.id ?? '']);
    });
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const fader = await screen.findByRole('slider', { name: 'Intensity' });
    fader.focus();
    fireEvent.keyDown(fader, { key: 'z', code: 'KeyZ', ctrlKey: true });
    await waitFor(() => expect(rig.program.callsOf('undo')).toHaveLength(1));
    act(() => editTarget.setLive());
  });

  it('leaves the key alone while Live is the target (Live values are not on the history)', async () => {
    const rig = setup();
    act(() => {
      editTarget.setLive();
      fixtureSelection.set([rig.par1.id]);
    });
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const fader = await screen.findByRole('slider', { name: 'Intensity' });
    fireEvent.keyDown(fader, { key: 'z', code: 'KeyZ', ctrlKey: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rig.program.callsOf('undo')).toHaveLength(0);
  });
});
