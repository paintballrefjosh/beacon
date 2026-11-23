import { fixtureProfileSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfile, FixtureProfileId } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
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
      { id: 'cw', name: 'Colour', kind: 'color', slots: [{ name: 'Red', color: '#ff0000' }] },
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
    expect(screen.getByRole('button', { name: 'Record cue' })).toBeDisabled();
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
    expect(screen.getByLabelText('Intensity level')).toHaveTextContent('80%');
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
    expect(within(section).getByText('In programmer')).toBeInTheDocument();
    expect(within(section).getByLabelText('Intensity level')).toHaveTextContent('60%');
    expect(screen.getByRole('region', { name: 'Color' })).toHaveAttribute('data-active', 'true');
    expect(screen.getByText('4 values programmed')).toBeInTheDocument();

    await user.click(within(section).getByRole('button', { name: /Release Intensity/ }));
    // The server only clears everything, so the colour is put back.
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

describe('Programmer panel: colour', () => {
  it('sends a linear colour intent for swatches, RGB inputs and the white boost', async () => {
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
    expect(screen.getByLabelText('Hex colour')).toHaveValue('#ffff00');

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
    const wheel = await screen.findByRole('application', { name: /Colour wheel/ });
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

  it('shows the colour wheel slots of the profile and sends them as capabilities', async () => {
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

describe('Programmer panel: selection tools, clear and mode', () => {
  it('steps through the selection and highlights', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.on('selection.next', () => ({
      selection: [rig.par2.id],
      stepping: { index: 1, total: 2 },
    }));
    fixtureSelection.set([rig.par1.id, rig.par2.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    await user.click(screen.getByRole('button', { name: /^Next fixture/ }));
    await waitFor(() => expect(fixtureSelection.get()).toEqual([rig.par2.id]));
    await user.click(screen.getByRole('button', { name: 'Highlight' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.highlight')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.highlight')[0]?.input).toEqual({ on: true });
    // The programmer's own pushes drive the stepping label.
    const { socket } = renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await waitFor(() => expect(socket.handlers.get('programmer')?.size).toBe(1));
    act(() =>
      socket.emit('programmer', {
        ...rig.program.programmer,
        selection: [rig.par2.id],
        stepping: { index: 1, total: 2 },
        highlight: true,
      }),
    );
    expect((await screen.findAllByText('Fixture 2 of 2')).length).toBeGreaterThan(0);
  });

  it('clears the programmer, with an optional fade, and the selection', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = {
      ...rig.program.programmer,
      values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 1 } } },
    };
    fixtureSelection.set([rig.par1.id]);
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const clear = await screen.findByRole('button', { name: 'Clear' });
    await waitFor(() => expect(clear).toBeEnabled());
    await user.click(clear);
    await user.selectOptions(screen.getByLabelText('Fade time for Clear'), '2');
    await user.click(clear);
    await waitFor(() => expect(rig.program.callsOf('programmer.clear')).toHaveLength(2));
    expect(rig.program.callsOf('programmer.clear').map((c) => c.input)).toEqual([
      {},
      { fadeSec: 2 },
    ]);
    await user.click(screen.getByRole('button', { name: 'Deselect' }));
    expect(fixtureSelection.get()).toEqual([]);
  });

  it('switches to blind with a banner, a target picker and a confirmed commit', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const cuelist = rig.program.cuelists[0];
    const cue2 = cuelist?.cues[1];
    rig.program.on('programmer.commitBlind', () => ({
      target: { kind: 'cue', cue: cue2 },
    }));
    rig.program.programmer = {
      ...rig.program.programmer,
      values: { [rig.par1.id]: { Dimmer: { kind: 'raw', value: 1 } } },
    };
    fixtureSelection.set([rig.par1.id]);
    const { socket } = renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    expect(screen.queryByText('BLIND')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Blind' }));
    expect(rig.program.callsOf('programmer.setMode').at(-1)?.input).toEqual({ mode: 'blind' });
    // The server confirms on the programmer topic.
    act(() => socket.emit('programmer', { ...rig.program.programmer, mode: 'blind' }));
    expect(await screen.findByText('BLIND')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Highlight' })).toBeDisabled();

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

describe('Programmer panel: record bar', () => {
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
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record cue' }));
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
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record cue' }));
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
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record cue' }));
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
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Record cue' }));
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
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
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
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    expect(await screen.findByRole('button', { name: 'Update cue' })).toBeDisabled();
  });

  it('records a preset from the record bar', async () => {
    const user = userEvent.setup();
    const rig = recordSetup();
    rig.program.on('preset.recordFromOutput', () => ({
      preset: {
        id: newId(),
        number: 1,
        name: 'Mine',
        category: 'Intensity',
        scope: 'show',
        values: {},
      },
      created: true,
    }));
    renderProgram(<ProgrammerPanel {...panelProps} />, { program: rig.program });
    const open = await screen.findByRole('button', { name: 'Record preset' });
    await waitFor(() => expect(open).toBeEnabled());
    await user.click(open);
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(within(dialog).getByLabelText('Category'), 'Intensity');
    await user.click(within(dialog).getByRole('checkbox', { name: /Global/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Record preset' }));
    await waitFor(() => expect(rig.program.callsOf('preset.recordFromOutput')).toHaveLength(1));
    expect(rig.program.callsOf('preset.recordFromOutput')[0]?.input).toEqual({
      category: 'Intensity',
      source: 'selected',
      fixtureIds: [rig.par1.id],
      families: ['Intensity'],
      merge: false,
      global: true,
      includeEffects: false,
    });
  });
});
