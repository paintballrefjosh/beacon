import type { Fixture } from '@beacon/core';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RemoteBoundary } from '../src/remote/remote-boundary.js';
import { RemoteShell } from '../src/remote/remote-shell.js';
import { favoritePresets } from '../src/state/favorite-presets.js';
import { PhoneRemoteDialog } from '../src/workspace/phone-remote-dialog.js';
import { QrCode } from '../src/ui/qr-code.js';
import {
  FakeProgram,
  makeCue,
  makeCuelist,
  makeGroup,
  makePreset,
  renderProgram,
} from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const par = makeProfile(['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']);
const mover = makeProfile(['Pan', 'Tilt', 'Dimmer', 'Zoom', 'Focus1']);

interface Rig {
  program: FakeProgram;
  f12: Fixture;
  f13: Fixture;
  f20: Fixture;
}

function setup(): Rig {
  const program = new FakeProgram();
  program.rig.profiles = [par, mover];
  const f12 = makeFixture(par, 12);
  const f13 = makeFixture(par, 13);
  const f20 = makeFixture(mover, 20);
  program.rig.fixtures = [f12, f13, f20];
  program.groups = [makeGroup(1, 'Front', [f12.id, f13.id], '#ff8800')];
  program.programmer = { ...program.programmer, selection: [] };
  return { program, f12, f13, f20 };
}

function pointer(element: Element, type: string, x: number, y = 0) {
  fireEvent(element, new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
}
function layout(element: Element, width = 200, height = 200) {
  element.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width, height, right: width, bottom: height, x: 0, y: 0 }) as DOMRect;
}

async function typeNumber(user: ReturnType<typeof userEvent.setup>, digits: string) {
  for (const digit of digits) await user.click(screen.getByRole('button', { name: digit }));
  await user.click(screen.getByRole('button', { name: 'Select fixture' }));
}

describe('Remote: a crash', () => {
  it('shows a way back instead of a blank page', async () => {
    const user = userEvent.setup();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let broken = true;
    const Part = () => {
      if (broken) throw new Error('boom');
      return <p>Working</p>;
    };
    render(
      <RemoteBoundary message="Something went wrong" retry="Try again">
        <Part />
      </RemoteBoundary>,
    );
    expect(screen.getByTestId('remote-crashed')).toHaveTextContent('Something went wrong');
    broken = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Working')).toBeInTheDocument();
    logged.mockRestore();
  });
});

describe('Remote: fixture picker', () => {
  it('picks a fixture by number on the keypad (selection.set)', async () => {
    const user = userEvent.setup();
    const rig = setup();
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByText('No fixture selected');
    await typeNumber(user, '12');
    await waitFor(() => expect(rig.program.callsOf('selection.set')).toHaveLength(1));
    expect(rig.program.callsOf('selection.set')[0]?.input).toEqual({ fixtureIds: [rig.f12.id] });
    expect(screen.getByTestId('remote-fixture')).toHaveTextContent('Fixture 12Fixture 12');
  });

  it('says so for a number that does not exist and sends nothing', async () => {
    const user = userEvent.setup();
    const rig = setup();
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByText('No fixture selected');
    await typeNumber(user, '99');
    expect(await screen.findByRole('alert')).toHaveTextContent('There is no fixture 99');
    expect(rig.program.callsOf('selection.set')).toHaveLength(0);
  });

  it('steps with Next and Previous through all fixtures by number, wrapping around', async () => {
    const user = userEvent.setup();
    const rig = setup();
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByText('No fixture selected');
    await user.click(screen.getByRole('button', { name: 'Next fixture' }));
    await user.click(screen.getByRole('button', { name: 'Next fixture' }));
    await user.click(screen.getByRole('button', { name: 'Next fixture' }));
    await user.click(screen.getByRole('button', { name: 'Next fixture' }));
    await user.click(screen.getByRole('button', { name: 'Previous fixture' }));
    await waitFor(() => expect(rig.program.callsOf('selection.set')).toHaveLength(5));
    expect(rig.program.callsOf('selection.set').map((c) => c.input['fixtureIds'])).toEqual([
      [rig.f12.id],
      [rig.f13.id],
      [rig.f20.id],
      [rig.f12.id],
      [rig.f20.id],
    ]);
  });

  it('a group chip narrows Next and Previous, and "All of" selects the whole group', async () => {
    const user = userEvent.setup();
    const rig = setup();
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByText('No fixture selected');
    await user.click(await screen.findByRole('button', { name: 'Front' }));
    await user.click(screen.getByRole('button', { name: 'Next fixture' }));
    await user.click(screen.getByRole('button', { name: 'Next fixture' }));
    await user.click(screen.getByRole('button', { name: 'All of Front' }));
    await waitFor(() => expect(rig.program.callsOf('selection.set')).toHaveLength(4));
    expect(rig.program.callsOf('selection.set').map((c) => c.input)).toEqual([
      { fixtureIds: [rig.f12.id] },
      { fixtureIds: [rig.f13.id] },
      { fixtureIds: [rig.f12.id] },
      { groupIds: [rig.program.groups[0]?.id] },
    ]);
    expect(screen.getByTestId('remote-fixture')).toHaveTextContent('2 fixtures');
  });
});

describe('Remote: controls', () => {
  it('offers no controls without a fixture and says to pick one', async () => {
    renderProgram(<RemoteShell />, { program: setup().program });
    expect(await screen.findByText('Pick a fixture to start.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Highlight' })).toBeDisabled();
    expect(screen.queryByRole('region', { name: 'Intensity' })).toBeNull();
  });

  it('intensity: 0, 50% and Full buttons send exact levels to the selection', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f12.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    await user.click(screen.getByRole('button', { name: 'Full' }));
    await user.click(screen.getByRole('button', { name: '50%' }));
    await user.click(screen.getByRole('button', { name: '0' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setIntensity')).toHaveLength(3));
    expect(rig.program.callsOf('programmer.setIntensity').map((c) => c.input)).toEqual([
      { level: 1 },
      { level: 0.5 },
      { level: 0 },
    ]);
  });

  it('intensity: a dragged fader is throttled and ends on the final value', async () => {
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f12.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    const fader = await screen.findByRole('slider', { name: 'Intensity' });
    layout(fader);
    const started = Date.now();
    pointer(fader, 'pointerdown', 0, 180);
    for (let y = 179; y >= 40; y--) pointer(fader, 'pointermove', 0, y);
    const elapsed = Date.now() - started;
    expect(fader).toHaveAttribute('aria-valuenow', '80');
    pointer(fader, 'pointerup', 0, 40);
    await waitFor(() =>
      expect(rig.program.callsOf('programmer.setIntensity').length).toBeGreaterThan(1),
    );
    const calls = rig.program.callsOf('programmer.setIntensity');
    expect(calls.length).toBeLessThanOrEqual(elapsed / 33 + 3);
    expect(calls.length).toBeLessThan(40);
    expect(calls.at(-1)?.input).toEqual({ level: 0.8 });
  });

  it('color: swatches send a linear color intent; a par has no position controls', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f12.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByRole('region', { name: 'Color' });
    expect(screen.queryByRole('region', { name: 'Position' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Zoom' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Red' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.setColor')).toHaveLength(1));
    expect(rig.program.callsOf('programmer.setColor')[0]?.input).toEqual({
      color: { r: 1, g: 0, b: 0, whiteBoost: false },
    });
  });

  it('position, zoom and focus appear for a mover; the XY pad sends throttled pan and tilt', async () => {
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f20.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByRole('region', { name: 'Position' });
    expect(screen.getByRole('region', { name: 'Zoom' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Focus' })).toBeInTheDocument();
    const pad = screen.getByRole('application', { name: 'Pan and tilt pad' });
    layout(pad);
    pointer(pad, 'pointerdown', 100, 100);
    for (let x = 101; x <= 150; x++) pointer(pad, 'pointermove', x, 60);
    pointer(pad, 'pointerup', 150, 60);
    await waitFor(() =>
      expect(rig.program.callsOf('programmer.setAttribute').length).toBeGreaterThan(1),
    );
    const calls = rig.program.callsOf('programmer.setAttribute');
    expect(calls.length).toBeLessThan(30);
    const pans = calls.filter((c) => c.input['attribute'] === 'Pan');
    const tilts = calls.filter((c) => c.input['attribute'] === 'Tilt');
    expect(pans.at(-1)?.input['value']).toEqual({ kind: 'raw', value: 0.75 });
    expect(tilts.at(-1)?.input['value']).toEqual({ kind: 'raw', value: 0.7 });
  });

  it('zoom slider sends the Zoom attribute', async () => {
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f20.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    const zoom = await screen.findByRole('slider', { name: 'Zoom' });
    layout(zoom, 200, 40);
    pointer(zoom, 'pointerdown', 100);
    pointer(zoom, 'pointerup', 100);
    await waitFor(() =>
      expect(rig.program.callsOf('programmer.setAttribute').length).toBeGreaterThan(0),
    );
    expect(rig.program.callsOf('programmer.setAttribute').at(-1)?.input).toEqual({
      attribute: 'Zoom',
      value: { kind: 'raw', value: 0.5 },
    });
  });

  it('highlight toggles on and off', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f12.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    const button = await screen.findByRole('button', { name: 'Highlight' });
    await user.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    await user.click(button);
    await waitFor(() => expect(rig.program.callsOf('programmer.highlight')).toHaveLength(2));
    expect(rig.program.callsOf('programmer.highlight').map((c) => c.input)).toEqual([
      { on: true },
      { on: false },
    ]);
  });

  it('flash highlights for a moment, then turns it off again', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f12.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('button', { name: 'Flash' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.highlight')).toHaveLength(1));
    await waitFor(() => expect(rig.program.callsOf('programmer.highlight')).toHaveLength(2), {
      timeout: 3000,
    });
    expect(rig.program.callsOf('programmer.highlight').map((c) => c.input)).toEqual([
      { on: true },
      { on: false },
    ]);
  });

  it('clear keeps a running highlight; release clears and drops the selection', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.programmer = {
      ...rig.program.programmer,
      selection: [rig.f12.id],
      highlight: true,
    };
    renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByRole('region', { name: 'Intensity' });
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.highlight')).toHaveLength(1));
    expect(rig.program.calls.map((c) => c.name)).toEqual([
      'programmer.clear',
      'programmer.highlight',
    ]);
    await user.click(screen.getByRole('button', { name: 'Release' }));
    await waitFor(() => expect(rig.program.callsOf('selection.clear')).toHaveLength(1));
    expect(rig.program.calls.map((c) => c.name).slice(2)).toEqual([
      'programmer.clear',
      'selection.clear',
    ]);
  });
});

describe('Remote: modes, permissions and connection', () => {
  it('an Operator sees "ask an admin" on Focus and gets the Playback tab', async () => {
    const user = userEvent.setup();
    const rig = setup();
    rig.program.cuelists = [
      makeCuelist(2, 'Sunday', (id) => [makeCue(id, '1', { name: 'Welcome' })]),
    ];
    renderProgram(<RemoteShell />, { program: rig.program, role: 'operator' });
    // No programmer access: the remote opens on Playback, and there is no LIVE badge.
    expect(await screen.findByRole('button', { name: 'GO' })).toBeInTheDocument();
    expect(screen.queryByTestId('remote-mode')).toBeNull();
    await user.click(screen.getByRole('tab', { name: 'Focus' }));
    expect(screen.getByTestId('remote-no-access')).toHaveTextContent(
      'Ask an admin for edit access',
    );
    expect(screen.queryByRole('button', { name: 'Highlight' })).toBeNull();
  });

  it('shows a reconnect banner and switches the picker off while disconnected', async () => {
    const rig = setup();
    const view = renderProgram(<RemoteShell />, { program: rig.program });
    await screen.findByText('No fixture selected');
    expect(screen.queryByTestId('remote-offline')).toBeNull();
    act(() => view.socket.setState('reconnecting'));
    expect(await screen.findByTestId('remote-offline')).toHaveTextContent('Reconnecting');
    expect(screen.getByRole('button', { name: 'Next fixture' })).toBeDisabled();
    act(() => view.socket.setState('open'));
    await waitFor(() => expect(screen.queryByTestId('remote-offline')).toBeNull());
  });
});

describe('Remote: presets tab', () => {
  const raw = (value: number) => ({ kind: 'raw' as const, value });

  function withPresets() {
    const rig = setup();
    const red = makePreset('Color', 1, 'Red', {
      [rig.f12.id]: { ColorAdd_R: raw(1), ColorAdd_G: raw(0), ColorAdd_B: raw(0) },
    });
    const drums = makePreset('Position', 1, 'Drums', {
      [rig.f20.id]: { Pan: raw(0.5), Tilt: raw(0.2) },
    });
    rig.program.presets = [red, drums];
    return { ...rig, red, drums };
  }

  it('picks a group, then a tap applies the preset to it', async () => {
    const user = userEvent.setup();
    const rig = withPresets();
    renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Presets' }));
    await user.click(await screen.findByRole('button', { name: 'Color' }));
    // Nothing selected: nothing to apply to.
    expect(await screen.findByRole('button', { name: 'Red' })).toBeDisabled();
    expect(screen.getByText(/Pick a group above/)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Front' }));
    expect(screen.getByTestId('remote-preset-target')).toHaveTextContent('Front');
    await user.click(screen.getByRole('button', { name: 'Red' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.applyPreset')).toHaveLength(1));
    expect(rig.program.callsOf('selection.set')[0]?.input).toEqual({
      groupIds: [rig.program.groups[0]?.id],
    });
    expect(rig.program.callsOf('programmer.applyPreset')[0]?.input).toEqual({
      presetId: rig.red.id,
      fixtureIds: [rig.f12.id, rig.f13.id],
    });
  });

  it('shows only categories with presets, and dims one with nothing for the lights', async () => {
    const user = userEvent.setup();
    const rig = withPresets();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f12.id] };
    renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Presets' }));
    const categories = await screen.findByRole('group', { name: 'Preset categories' });
    expect(within(categories).getAllByRole('button')).toHaveLength(2);
    await user.click(within(categories).getByRole('button', { name: 'Position' }));
    expect(screen.getByRole('button', { name: 'Drums' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByRole('button', { name: 'Drums' })).toBeEnabled();
    // The category stays chosen while another tab is open.
    await user.click(screen.getByRole('tab', { name: 'Focus' }));
    await user.click(screen.getByRole('tab', { name: 'Presets' }));
    expect(await screen.findByRole('button', { name: 'Drums' })).toBeInTheDocument();
  });

  it('marks the preset in use, and Clear empties Live', async () => {
    const user = userEvent.setup();
    const rig = withPresets();
    rig.program.programmer = {
      ...rig.program.programmer,
      selection: [rig.f12.id],
      values: { [rig.f12.id]: { Preset_Color: { kind: 'preset', presetId: rig.red.id } } },
    };
    renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Presets' }));
    await user.click(await screen.findByRole('button', { name: 'Color' }));
    expect(await screen.findByRole('button', { name: 'Red (in use)' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.clear')).toHaveLength(1));
  });

  it('stars favorites without touching the lights, and opens on them next time', async () => {
    window.localStorage.clear();
    favoritePresets.reset();
    const user = userEvent.setup();
    const rig = withPresets();
    const view = renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Presets' }));
    await user.click(await screen.findByRole('button', { name: 'Position' }));
    expect(screen.queryByRole('button', { name: 'Favorites' })).toBeNull();
    // Works with nothing selected.
    await user.click(screen.getByRole('button', { name: 'Choose favorites' }));
    await user.click(screen.getByRole('button', { name: 'Drums', pressed: false }));
    expect(screen.getByRole('button', { name: 'Drums' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Color' }));
    await user.click(screen.getByRole('button', { name: 'Red' }));
    await user.click(screen.getByRole('button', { name: 'Red' })); // and off again
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(rig.program.callsOf('programmer.applyPreset')).toHaveLength(0);
    view.unmount();

    // As after a reload: read from the phone's storage.
    favoritePresets.reset();
    renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Presets' }));
    const favorites = await screen.findByRole('group', { name: 'Favorites' });
    expect(within(favorites).getAllByRole('button')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'All' }));
    await user.click(within(favorites).getByRole('button', { name: 'Drums' }));
    await waitFor(() => expect(rig.program.callsOf('programmer.applyPreset')).toHaveLength(1));
    // The last star gone, so is the Favorites button.
    await user.click(screen.getByRole('button', { name: 'Choose favorites' }));
    await user.click(screen.getByRole('button', { name: 'Drums' }));
    expect(screen.queryByRole('button', { name: 'Favorites' })).toBeNull();
    window.localStorage.clear();
    favoritePresets.reset();
  });

  it('is off without edit access and while disconnected', async () => {
    const user = userEvent.setup();
    const rig = withPresets();
    rig.program.programmer = { ...rig.program.programmer, selection: [rig.f12.id] };
    const view = renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Presets' }));
    await user.click(await screen.findByRole('button', { name: 'Color' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Red' })).toBeEnabled());
    act(() => view.socket.setState('reconnecting'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Red' })).toBeDisabled());
    view.unmount();
    renderProgram(<RemoteShell />, { program: rig.program, role: 'operator' });
    await user.click(await screen.findByRole('tab', { name: 'Presets' }));
    expect(await screen.findByTestId('remote-no-access')).toBeInTheDocument();
  });
});

describe('Remote: playback tab', () => {
  it('shows what is on stage and next, and runs GO and Back on the cuelist', async () => {
    const user = userEvent.setup();
    const rig = setup();
    const list = makeCuelist(2, 'Sunday', (id) => [
      makeCue(id, '1', { name: 'Welcome' }),
      makeCue(id, '2', { name: 'Worship' }),
    ]);
    rig.program.cuelists = [list];
    rig.program.playback = {
      programVersion: 1,
      grandMaster: 1,
      blackout: false,
      tempo: { bpm: 120, beatPhase: 0 },
      cuelists: [
        {
          cuelistId: list.id,
          number: 2,
          name: 'Sunday',
          activeCueId: list.cues[0]?.id ?? null,
          activeCueNumber: '1',
          activeCueName: 'Welcome',
          nextCueId: list.cues[1]?.id ?? null,
          nextCueNumber: '2',
          progress: 1,
          pendingTriggerSec: null,
          master: 1,
          releasing: false,
          paused: false,
          leavingCueId: null,
          leavingFrom: 1,
        },
      ],
    };
    rig.program.showLocked = true;
    rig.program.lockedBy = { displayName: 'Sarah', at: '2026-01-01T10:00:00.000Z' };
    renderProgram(<RemoteShell />, { program: rig.program });
    await user.click(await screen.findByRole('tab', { name: 'Playback' }));
    await waitFor(() => expect(screen.getByTestId('remote-now')).toHaveTextContent('1Welcome'));
    await waitFor(() => expect(screen.getByTestId('remote-next')).toHaveTextContent('2Worship'));
    expect(await screen.findByTestId('remote-locked')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'GO' }));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() =>
      expect(rig.program.calls.map((c) => c.name)).toEqual(['cuelist.go', 'cuelist.back']),
    );
    expect(rig.program.callsOf('cuelist.go')[0]?.input).toEqual({ cuelistId: list.id });
    // Release needs a hold: a tap does nothing.
    await user.click(screen.getByRole('button', { name: 'Hold to release' }));
    expect(rig.program.callsOf('cuelist.release')).toHaveLength(0);
  });
});

describe('Phone remote dialog and QR code', () => {
  const page = { protocol: 'http:', hostname: 'localhost', port: '8080' };
  const nic = (name: string, address: string, internal = false) => ({
    name,
    address,
    netmask: '255.255.255.0',
    broadcast: '',
    cidr: 24,
    mac: '',
    internal,
  });

  it('lists the LAN addresses with a QR code, and hints when LAN access is off', async () => {
    const rig = setup();
    rig.program.interfaces = [nic('lo', '127.0.0.1', true), nic('eth0', '192.168.1.20')];
    rig.program.adminSettings = { 'network.host': '127.0.0.1', 'network.port': 8080 };
    renderProgram(<PhoneRemoteDialog open onOpenChange={() => undefined} page={page} />, {
      program: rig.program,
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('http://192.168.1.20:8080/remote')).toBeInTheDocument();
    expect(within(dialog).getByTestId('remote-lan-off')).toHaveTextContent('LAN access is off');
    expect(within(dialog).getByTestId('remote-lan-off')).toHaveTextContent('0.0.0.0');
    expect(
      within(dialog).getByRole('img', {
        name: 'QR code for http://192.168.1.20:8080/remote',
      }),
    ).toBeInTheDocument();
  });

  it('has no LAN hint when the server listens on the network', async () => {
    const rig = setup();
    rig.program.interfaces = [nic('eth0', '10.0.0.7')];
    rig.program.adminSettings = { 'network.host': '0.0.0.0', 'network.port': 8080 };
    renderProgram(<PhoneRemoteDialog open onOpenChange={() => undefined} page={page} />, {
      program: rig.program,
    });
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('http://10.0.0.7:8080/remote');
    await waitFor(() => expect(within(dialog).queryByTestId('remote-lan-off')).toBeNull());
  });

  it('shows HTTPS addresses, and where to get the certificate, once HTTPS is on', async () => {
    const rig = setup();
    rig.program.interfaces = [nic('eth0', '10.0.0.7')];
    rig.program.adminSettings = { 'network.host': '0.0.0.0' };
    rig.program.tls = { active: true, ownCertificate: false, fingerprint: 'AB:CD', error: null };
    renderProgram(<PhoneRemoteDialog open onOpenChange={() => undefined} page={page} />, {
      program: rig.program,
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('https://10.0.0.7:8080/remote')).toBeInTheDocument();
    expect(within(dialog).getByText('https://10.0.0.7:8080/api/v1/tls/ca.crt')).toBeInTheDocument();
    // This computer itself keeps its own address.
    expect(within(dialog).getByText('http://localhost:8080/remote')).toBeInTheDocument();
  });

  it("a Programmer sees this browser's own address and a loopback hint", async () => {
    const rig = setup();
    renderProgram(<PhoneRemoteDialog open onOpenChange={() => undefined} page={page} />, {
      program: rig.program,
      role: 'programmer',
    });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('http://localhost:8080/remote')).toBeInTheDocument();
    expect(within(dialog).getByTestId('remote-lan-off')).toHaveTextContent(
      'Ask an administrator to turn on LAN access.',
    );
  });

  it('renders a QR code as an SVG path, and nothing for text that is too long', () => {
    const { container, rerender } = render(
      <QrCode text="http://192.168.1.20:8080/remote" label="code" />,
    );
    expect(container.querySelector('svg path')?.getAttribute('d')).toMatch(/^M4 4h7v1h-7z/);
    rerender(<QrCode text={'x'.repeat(300)} label="code" />);
    expect(container.querySelector('svg')).toBeNull();
  });
});
