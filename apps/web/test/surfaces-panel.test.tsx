import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { BUILT_IN_TEMPLATES, expandTemplatePreset } from '@beacon/surfaces';
import { surfacesPanel } from '../src/panels/surfaces.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import type { FakeSocket } from './helpers.js';
import { FakeM7, makeBinding, makeSurface, renderM7 } from './m7-helpers.js';

const props = {} as PanelProps;
const Surfaces = surfacesPanel.component;

async function ready(socket: FakeSocket) {
  await waitFor(() => expect(socket.handlers.get('surfaces')?.size ?? 0).toBeGreaterThan(0));
}

function emit(socket: ReturnType<typeof renderM7>['socket'], data: unknown) {
  act(() => socket.emit('surfaces', data));
}

describe('Control surfaces panel', () => {
  it('is an Admin-level singleton panel', () => {
    expect(surfacesPanel.id).toBe('surfaces');
    expect(surfacesPanel.permission).toBe('surfaces.configure');
    expect(surfacesPanel.singleton).toBe(true);
  });

  it('lists surfaces with their connection status and an activity light that follows input', async () => {
    const fake = new FakeM7();
    const apc = makeSurface({ name: 'APC mini' });
    const off = makeSurface({
      name: 'Desk',
      templateId: undefined,
      status: { connected: false, lastInputAt: null, error: 'Port not found' },
    });
    fake.surfaces = [apc, off];
    const view = renderM7(<Surfaces {...props} />, { fake });

    const first = await screen.findByTestId('surface-APC mini');
    expect(within(first).getByText('Connected')).toBeInTheDocument();
    const second = screen.getByTestId('surface-Desk');
    expect(within(second).getByText('Not connected')).toBeInTheDocument();
    expect(within(second).getByText('Port not found')).toBeInTheDocument();

    await ready(view.socket);
    const light = within(first).getByTestId(`activity-${apc.id}`);
    expect(light).toHaveAttribute('data-last-input', '0');
    emit(view.socket, {
      type: 'input',
      surfaceId: apc.id,
      event: { kind: 'midi-note', channel: 1, number: 0, value: 1 },
    });
    expect(Number(light.getAttribute('data-last-input'))).toBeGreaterThan(0);
  });

  it('applies status events from the socket', async () => {
    const fake = new FakeM7();
    const apc = makeSurface({ status: { connected: false, lastInputAt: null } });
    fake.surfaces = [apc];
    const view = renderM7(<Surfaces {...props} />, { fake });
    const item = await screen.findByTestId('surface-APC mini');
    expect(within(item).getByText('Not connected')).toBeInTheDocument();
    await ready(view.socket);
    emit(view.socket, { type: 'status', surfaceId: apc.id, connected: true });
    await waitFor(() => expect(within(item).getByText('Connected')).toBeInTheDocument());
  });

  it('explains when MIDI is unavailable and still offers OSC', async () => {
    const fake = new FakeM7();
    fake.ports = {
      midi: {
        available: false,
        error: 'libasound.so.2: cannot open shared object',
        inputs: [],
        outputs: [],
      },
      osc: { available: true },
    };
    renderM7(<Surfaces {...props} />, { fake });
    const notice = await screen.findByTestId('midi-unavailable');
    expect(notice).toHaveTextContent('MIDI is not available on this server');
    expect(notice).toHaveTextContent('libasound.so.2: cannot open shared object');
    expect(notice).toHaveTextContent('OSC devices and everything else keep working');

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add surface' }));
    expect(await screen.findByRole('radio', { name: 'MIDI device' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'OSC (network)' })).toBeChecked();

    await user.type(screen.getByLabelText('Name'), 'TouchOSC');
    await user.clear(screen.getByLabelText('Listen port'));
    await user.type(screen.getByLabelText('Listen port'), '9000');
    await user.click(screen.getByRole('button', { name: 'Add surface', hidden: false }));
    await waitFor(() => expect(fake.callsOf('surface.create')).toHaveLength(1));
    expect(fake.callsOf('surface.create')[0]?.input).toEqual({
      name: 'TouchOSC',
      kind: 'osc',
      osc: { listenPort: 9000 },
      enabled: true,
    });
  });

  it('adds a MIDI surface: detects the template, pairs the output, then offers the preset', async () => {
    const fake = new FakeM7();
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByText(/No control surfaces yet/);
    await user.click(screen.getByRole('button', { name: 'Add surface' }));
    await user.selectOptions(
      await screen.findByLabelText('MIDI input port'),
      'APC mini mk2 MIDI 1',
    );
    expect(screen.getByText('Recognized as Akai APC mini mk2.')).toBeInTheDocument();
    expect(screen.getByLabelText('Device template')).toHaveValue('akai-apc-mini-mk2');
    expect(screen.getByLabelText('MIDI output port')).toHaveValue('APC mini mk2 MIDI 1');
    expect(screen.getByLabelText('Name')).toHaveValue('Akai APC mini mk2');

    await user.click(screen.getAllByRole('button', { name: 'Add surface' }).at(-1) as HTMLElement);
    await waitFor(() => expect(fake.callsOf('surface.create')).toHaveLength(1));
    expect(fake.callsOf('surface.create')[0]?.input).toEqual({
      name: 'Akai APC mini mk2',
      kind: 'midi',
      templateId: 'akai-apc-mini-mk2',
      midi: { inputName: 'APC mini mk2 MIDI 1', outputName: 'APC mini mk2 MIDI 1' },
      enabled: true,
    });
    // The preset dialog opens straight away for a surface with a template.
    expect(await screen.findByText('Apply a preset to Akai APC mini mk2')).toBeInTheDocument();
  });

  it('validates the add form', async () => {
    const fake = new FakeM7();
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add surface' }));
    await screen.findByLabelText('MIDI input port');
    await user.click(screen.getAllByRole('button', { name: 'Add surface' }).at(-1) as HTMLElement);
    expect(
      await screen.findByText('Choose the device’s input port.'.replace('’', "'")),
    ).toBeInTheDocument();
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    expect(fake.callsOf('surface.create')).toHaveLength(0);
  });

  it('previews a preset and adds it, or replaces the existing mappings', async () => {
    const fake = new FakeM7();
    const apc = makeSurface();
    apc.bindings = [makeBinding(apc.id, { input: { kind: 'midi-note', channel: 1, number: 0 } })];
    fake.surfaces = [apc];
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Apply preset…' }));
    const dialog = await screen.findByRole('dialog');

    const template = BUILT_IN_TEMPLATES.find((t) => t.id === 'akai-apc-mini-mk2');
    const count = expandTemplatePreset(template!, { surfaceId: apc.id }).length;
    expect(within(dialog).getByTestId('preset-summary')).toHaveTextContent(
      `${count} mappings will be created`,
    );
    expect(within(dialog).getByText('GO on cuelist 1-8')).toBeInTheDocument();
    expect(within(dialog).getByText('Grand Master')).toBeInTheDocument();
    // The existing mapping on pad 1 would run alongside.
    expect(within(dialog).getByText(/already has a mapping/)).toBeInTheDocument();

    await user.click(within(dialog).getByRole('radio', { name: /Replace the current mapping/ }));
    expect(within(dialog).getByText(/will be deleted first/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Replace mappings' }));
    await waitFor(() => expect(fake.callsOf('binding.applyTemplate')).toHaveLength(1));
    expect(fake.callsOf('binding.applyTemplate')[0]?.input).toEqual({
      surfaceId: apc.id,
      templateId: 'akai-apc-mini-mk2',
      presetId: 'cuelist-playback',
      options: { firstCuelist: 1 },
      replace: true,
    });
    // The new bindings are highlighted in the table.
    await waitFor(() =>
      expect(document.querySelectorAll('[data-highlight="true"]').length).toBe(count),
    );
  });

  it('uses the preset options', async () => {
    const fake = new FakeM7();
    fake.surfaces = [makeSurface()];
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Apply preset…' }));
    const dialog = await screen.findByRole('dialog');
    const first = within(dialog).getByLabelText('firstCuelist');
    await user.clear(first);
    await user.type(first, '11');
    expect(within(dialog).getByText('GO on cuelist 11-18')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Add mappings' }));
    await waitFor(() => expect(fake.callsOf('binding.applyTemplate')).toHaveLength(1));
    expect(fake.callsOf('binding.applyTemplate')[0]?.input).toMatchObject({
      options: { firstCuelist: 11 },
      replace: false,
    });
  });

  it('MIDI learn: arm, wait for the control, highlight the new binding; cancel works', async () => {
    const fake = new FakeM7();
    const apc = makeSurface();
    fake.surfaces = [apc];
    const view = renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByTestId('surface-APC mini');
    await ready(view.socket);

    await user.selectOptions(screen.getByLabelText('What should it do?'), 'GO (next cue)');
    const cuelist = screen.getByLabelText('Cuelist number');
    await user.clear(cuelist);
    await user.type(cuelist, '3');
    await user.click(screen.getByRole('button', { name: 'Learn' }));
    await waitFor(() => expect(fake.callsOf('surface.learn')).toHaveLength(1));
    expect(fake.callsOf('surface.learn')[0]?.input).toEqual({
      surfaceId: apc.id,
      target: { command: 'cuelist.go', args: { cuelistNumber: 3 }, behavior: 'trigger' },
    });
    expect(await screen.findByTestId('learn-waiting')).toHaveTextContent(
      'Move a control on your device…',
    );

    // The server learns a control and tells us.
    const learned = makeBinding(apc.id, {
      input: { kind: 'midi-note', channel: 1, number: 5 },
      args: { cuelistNumber: 3 },
    });
    fake.surface(apc.id).bindings.push(learned);
    emit(view.socket, { type: 'learned', surfaceId: apc.id, binding: learned });
    await waitFor(() => expect(screen.queryByTestId('learn-waiting')).not.toBeInTheDocument());
    const row = await screen.findByTestId(`binding-${learned.id}`);
    expect(row).toHaveAttribute('data-highlight', 'true');
    expect(row).toHaveTextContent('GO on cuelist 3');
    expect(row).toHaveTextContent('Pad row 1 (from bottom), column 6');

    // Learn again, then cancel.
    await user.selectOptions(screen.getByLabelText('What should it do?'), 'Grand Master (fader)');
    await user.click(screen.getByRole('button', { name: 'Learn' }));
    await screen.findByTestId('learn-waiting');
    expect(fake.callsOf('surface.learn')[1]?.input).toMatchObject({
      target: { command: 'master.grand.set', args: {}, behavior: 'fader' },
    });
    await user.click(screen.getByRole('button', { name: 'Cancel learn' }));
    await waitFor(() => expect(fake.callsOf('surface.cancelLearn')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('learn-waiting')).not.toBeInTheDocument());
  });

  it('cannot learn on a surface that is not connected', async () => {
    const fake = new FakeM7();
    fake.surfaces = [makeSurface({ status: { connected: false, lastInputAt: null } })];
    renderM7(<Surfaces {...props} />, { fake });
    const learn = await screen.findByRole('button', { name: 'Learn' });
    expect(learn).toBeDisabled();
    expect(screen.getByText('Connect and switch on the device first.')).toBeInTheDocument();
  });

  it('learns any command through the advanced picker, checking the arguments', async () => {
    const fake = new FakeM7();
    const apc = makeSurface();
    fake.surfaces = [apc];
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByTestId('surface-APC mini');
    await user.selectOptions(screen.getByLabelText('What should it do?'), 'Other command…');
    await user.selectOptions(screen.getByLabelText('Command'), 'tempo.set');
    const bpm = await screen.findByLabelText('bpm *');
    await user.type(bpm, '500');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Learn' })).toBeDisabled();
    await user.clear(bpm);
    await user.type(bpm, '128');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Learn' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Learn' }));
    await waitFor(() => expect(fake.callsOf('surface.learn')).toHaveLength(1));
    expect(fake.callsOf('surface.learn')[0]?.input).toEqual({
      surfaceId: apc.id,
      target: { command: 'tempo.set', args: { bpm: 128 }, behavior: 'trigger' },
    });
  });

  it('shows bindings in plain language and edits and deletes them', async () => {
    const fake = new FakeM7();
    const apc = makeSurface({ templateId: undefined });
    const go = makeBinding(apc.id, {
      input: { kind: 'midi-cc', channel: 1, number: 48 },
      command: 'cuelist.setMaster',
      args: { cuelistNumber: 2 },
      behavior: 'fader',
      feedback: { kind: 'midi-note', source: { kind: 'cuelist.active', cuelistNumber: 2 } },
    });
    const other = makeBinding(apc.id, {
      input: { kind: 'osc', address: '/1/push1' },
      command: 'tempo.set',
      args: { bpm: 90 },
    });
    apc.bindings = [go, other];
    fake.surfaces = [apc];
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    const row = await screen.findByTestId(`binding-${go.id}`);
    expect(row).toHaveTextContent('Controller 48 · channel 1');
    expect(row).toHaveTextContent('Master level of cuelist 2');
    expect(row).toHaveTextContent('Fader');
    expect(row).toHaveTextContent('Lit while cuelist 2 is active');
    expect(screen.getByTestId(`binding-${other.id}`)).toHaveTextContent('Set tempo: bpm 90');

    await user.click(within(row).getByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog');
    await user.selectOptions(
      within(dialog).getByLabelText('What should it do?'),
      'Back (previous cue)',
    );
    const number = within(dialog).getByLabelText('Cuelist number');
    expect(number).toHaveValue(2);
    await user.clear(number);
    await user.type(number, '4');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('binding.update')).toHaveLength(1));
    expect(fake.callsOf('binding.update')[0]?.input).toEqual({
      bindingId: go.id,
      input: { kind: 'midi-cc', channel: 1, number: 48 },
      command: 'cuelist.back',
      args: { cuelistNumber: 4 },
      behavior: 'trigger',
    });

    const second = await screen.findByTestId(`binding-${other.id}`);
    await user.click(within(second).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(fake.callsOf('binding.delete')).toHaveLength(1));
    expect(fake.callsOf('binding.delete')[0]?.input).toEqual({ bindingId: other.id });
    await waitFor(() =>
      expect(screen.queryByTestId(`binding-${other.id}`)).not.toBeInTheDocument(),
    );
  });

  it('draws the device layout: bound controls, live activity and faders', async () => {
    const fake = new FakeM7();
    const apc = makeSurface();
    apc.bindings = [
      makeBinding(apc.id, { input: { kind: 'midi-note', channel: 1, number: 0 } }),
      makeBinding(apc.id, {
        input: { kind: 'midi-cc', channel: 1, number: 48 },
        command: 'cuelist.setMaster',
        args: { cuelistNumber: 1 },
        behavior: 'fader',
      }),
    ];
    fake.surfaces = [apc];
    const view = renderM7(<Surfaces {...props} />, { fake });
    await screen.findByTestId('surface-detail');
    const map = screen.getByRole('group', { name: 'Akai APC mini mk2 controls' });
    const pad = map.querySelector('[data-control="pad-r1-c1"]') as HTMLElement;
    const free = map.querySelector('[data-control="pad-r1-c2"]') as HTMLElement;
    expect(pad).toHaveAttribute('data-bound', 'true');
    expect(pad).toHaveAccessibleName('Pad row 1 (from bottom), column 1: GO on cuelist 1');
    expect(free).toHaveAttribute('data-bound', 'false');
    expect(map.querySelectorAll('[data-control^="pad-"]')).toHaveLength(64);

    await ready(view.socket);
    expect(pad).toHaveAttribute('data-activity', '0');
    emit(view.socket, {
      type: 'input',
      surfaceId: apc.id,
      event: { kind: 'midi-note', channel: 1, number: 0, value: 1 },
    });
    expect(Number(pad.getAttribute('data-activity'))).toBeGreaterThan(0);
    expect(free).toHaveAttribute('data-activity', '0');

    // Clicking a bound control marks its row.
    await userEvent.setup().click(pad);
    const rows = document.querySelectorAll('[data-focused="true"]');
    expect(rows).toHaveLength(1);

    // A fader shows the last level it sent.
    const fader = map.querySelector('[data-control="fader-1"]') as HTMLElement;
    emit(view.socket, {
      type: 'input',
      surfaceId: apc.id,
      event: { kind: 'midi-cc', channel: 1, number: 48, value: 64 },
    });
    expect((fader.firstElementChild as HTMLElement).style.height).toBe('50%');
  });

  it('deletes a surface after confirmation', async () => {
    const fake = new FakeM7();
    const apc = makeSurface();
    apc.bindings = [makeBinding(apc.id)];
    fake.surfaces = [apc];
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    const detail = await screen.findByTestId('surface-detail');
    await user.click(within(detail).getAllByRole('button', { name: 'Delete' })[0] as HTMLElement);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Delete APC mini and its 1 mapping?');
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(fake.callsOf('surface.delete')).toHaveLength(1));
    expect(await screen.findByText(/No control surfaces yet/)).toBeInTheDocument();
  });

  it('switches a surface on and off', async () => {
    const fake = new FakeM7();
    const apc = makeSurface();
    fake.surfaces = [apc];
    renderM7(<Surfaces {...props} />, { fake });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('checkbox', { name: 'Enable APC mini' }));
    await waitFor(() => expect(fake.callsOf('surface.update')).toHaveLength(1));
    expect(fake.callsOf('surface.update')[0]?.input).toEqual({ surfaceId: apc.id, enabled: false });
    expect(await screen.findByText('Switched off')).toBeInTheDocument();
  });
});
