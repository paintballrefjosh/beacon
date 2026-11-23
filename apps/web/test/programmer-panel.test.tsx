import { fixtureProfileSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfile, FixtureProfileId } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { LiveView } from '../src/panels/live-view.js';
import { programmerPanel } from '../src/panels/programmer.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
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
  it('asks for a selection and offers no controls without one', async () => {
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: setup().program });
    expect(await screen.findByText(/Nothing selected/)).toBeInTheDocument();
    expect(screen.getByText('0 fixtures selected')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Intensity' })).toBeNull();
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

  it('shows a blind banner with a way out when the programmer is blind, plus a target picker and a confirmed commit', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const cuelist = rig.program.cuelists[0];
    const cue2 = cuelist?.cues[1];
    rig.program.on('programmer.commitBlind', () => ({
      target: { kind: 'cue', cue: cue2 },
    }));
    rig.program.programmer = {
      ...rig.program.programmer,
      mode: 'blind',
      values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 1 } } },
    };
    fixtureSelection.set([rig.par1.id]);
    const { socket } = renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    expect(await screen.findByText('BLIND')).toBeInTheDocument();

    // Pick a cue as the blind target.
    const bar = screen.getByRole('group', { name: 'Blind target' });
    await user.selectOptions(within(bar).getByLabelText('Target'), 'cue');
    await user.selectOptions(await within(bar).findByLabelText('Cue'), cue2?.id ?? '');
    await waitFor(() => expect(rig.program.callsOf('programmer.setTarget')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setTarget')[0]?.input).toEqual({
      target: { kind: 'cue', cuelistId: cuelist?.id, cueId: cue2?.id },
    });
    act(() =>
      socket.emit('programmer', {
        ...rig.program.programmer,
        mode: 'blind',
        target: { kind: 'cue', cuelistId: cuelist?.id, cueId: cue2?.id },
      }),
    );
    expect(await within(bar).findByText('Cue 2 in Worship Set')).toBeInTheDocument();

    // Commit asks first.
    await user.click(within(bar).getByRole('button', { name: 'Commit to target' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Cue 2 in Worship Set');
    expect(rig.program.callsOf('programmer.commitBlind')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Commit to target' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.commitBlind')).toHaveLength(1));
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

  it('can target a preset while blind', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.presets = [
      {
        id: newId(),
        number: 1,
        name: 'Warm',
        category: 'Color',
        scope: 'show',
        values: { byFixture: {}, byProfile: {} },
      },
    ];
    rig.program.programmer = { ...rig.program.programmer, mode: 'blind' };
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const bar = await screen.findByRole('group', { name: 'Blind target' });
    await user.selectOptions(within(bar).getByLabelText('Target'), 'preset');
    await user.selectOptions(
      await within(bar).findByLabelText('Preset'),
      rig.program.presets[0]?.id ?? '',
    );
    await waitFor(() => expect(rig.program.callsOf('programmer.setTarget')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setTarget')[0]?.input).toEqual({
      target: { kind: 'preset', presetId: rig.program.presets[0]?.id },
    });
  });
});

describe('Live tab: record and update cue (moved out of the panel)', () => {
  function recordSetup() {
    const rig = setup();
    const cuelist = rig.program.cuelists[0];
    rig.program.programmer = {
      ...rig.program.programmer,
      values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 1 } } },
    };
    rig.program.on('cue.record', (input) => ({
      cue: makeCue(
        cuelist?.id ?? newId(),
        typeof input['cueNumber'] === 'string' ? input['cueNumber'] : '3',
        { name: 'Rec' },
      ),
      created: true,
    }));
    fixtureSelection.set([rig.par1.id]);
    return { ...rig, cuelist };
  }

  it('records a cue into the focused cuelist with an automatic number', async () => {
    const user = userEvent.setup();
    const rig = recordSetup();
    cueFocus.focusCuelist(rig.cuelist?.id ?? '');
    renderProgram(<LiveView />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record…' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() =>
      expect(within(dialog).getByLabelText('Cuelist')).toHaveValue(rig.cuelist?.id),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Record cue' }));
    await waitFor(() => expect(rig.program.callsOf('cue.record')).toHaveLength(1));
    expect(rig.program.callsOf('cue.record')[0]?.input).toEqual({
      cuelistId: rig.cuelist?.id,
      mode: 'merge',
      recordMode: 'blocked',
      recordAs: 'reference',
    });
    expect(await screen.findByText('Recorded cue 3 in Worship Set')).toBeInTheDocument();
  });

  it('sends a typed number, mode, type and name', async () => {
    const user = userEvent.setup();
    const rig = recordSetup();
    cueFocus.focusCuelist(rig.cuelist?.id ?? '');
    renderProgram(<LiveView />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record…' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Cue number'), '5.5');
    await user.type(within(dialog).getByLabelText('Name (optional)'), 'Bridge');
    await user.selectOptions(within(dialog).getByLabelText('Cue type'), 'tracking');
    await user.selectOptions(within(dialog).getByLabelText('When the cue exists'), 'insert');
    await user.click(within(dialog).getByRole('button', { name: 'Record cue' }));
    await waitFor(() => expect(rig.program.callsOf('cue.record')).toHaveLength(1));
    expect(rig.program.callsOf('cue.record')[0]?.input).toEqual({
      cuelistId: rig.cuelist?.id,
      cueNumber: '5.5',
      mode: 'insert',
      recordMode: 'tracking',
      recordAs: 'reference',
      name: 'Bridge',
    });
  });

  it('validates the cue number and confirms before overwriting an existing cue', async () => {
    const user = userEvent.setup();
    const rig = recordSetup();
    cueFocus.focusCuelist(rig.cuelist?.id ?? '');
    renderProgram(<LiveView />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record…' }));
    const dialog = await screen.findByRole('dialog');
    const number = within(dialog).getByLabelText('Cue number');
    await user.type(number, 'abc');
    expect(within(dialog).getByText(/Use a number above 0/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Record cue' })).toBeDisabled();
    await user.clear(number);
    await user.type(number, '2');
    await user.selectOptions(within(dialog).getByLabelText('When the cue exists'), 'replace');
    await user.click(within(dialog).getByRole('button', { name: 'Record cue' }));
    // Nothing is sent yet: the dialog asks first.
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /Cue 2 in Worship Set already exists. Replace its values/,
    );
    expect(rig.program.callsOf('cue.record')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Back' }));
    expect(within(dialog).getByLabelText('Cue number')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Record cue' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Replace cue 2' }));
    await waitFor(() => expect(rig.program.callsOf('cue.record')).toHaveLength(1));
    expect(rig.program.callsOf('cue.record')[0]?.input).toMatchObject({
      cueNumber: '2',
      mode: 'replace',
    });
  });

  it('shows a server refusal inside the dialog', async () => {
    const user = userEvent.setup();
    const rig = recordSetup();
    rig.program.on('cue.record', () => {
      throw new Error('Cue 7 already exists');
    });
    cueFocus.focusCuelist(rig.cuelist?.id ?? '');
    renderProgram(<LiveView />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record…' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Record cue' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('updates the focused cue from the programmer after confirming', async () => {
    const user = userEvent.setup();
    const rig = recordSetup();
    const cue2 = rig.cuelist?.cues[1];
    rig.program.on('cue.updateFromProgrammer', () => ({ cue: cue2 }));
    cueFocus.focusCue(rig.cuelist?.id ?? '', cue2?.id ?? null);
    renderProgram(<LiveView />, { program: rig.program });
    const update = await screen.findByRole('button', { name: 'Update cue 2' });
    await waitFor(() => expect(update).toBeEnabled());
    await user.click(update);
    const dialog = await screen.findByRole('dialog');
    expect(rig.program.callsOf('cue.updateFromProgrammer')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Update cue' }));
    await waitFor(() => expect(rig.program.callsOf('cue.updateFromProgrammer')).toHaveLength(1));
    expect(rig.program.callsOf('cue.updateFromProgrammer')[0]?.input).toEqual({
      cuelistId: rig.cuelist?.id,
      cueId: cue2?.id,
      recordAs: 'reference',
    });
  });

  it('leaves Update cue disabled until a cue is focused', async () => {
    const rig = recordSetup();
    renderProgram(<LiveView />, { program: rig.program });
    expect(await screen.findByRole('button', { name: 'Update cue' })).toBeDisabled();
  });
});
