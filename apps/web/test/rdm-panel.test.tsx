import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { rdmPanel } from '../src/panels/rdm.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import type { FakeSocket } from './helpers.js';
import { FakeM7, makeDevice, renderM7 } from './m7-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const props = {} as PanelProps;
const Rdm = rdmPanel.component;

const LINE = {
  id: 'sim-1',
  kind: 'simulated' as const,
  name: 'Simulated line',
  universe: 1,
  status: 'idle' as const,
};
const MATCH = { profileId: 'p1', modeId: 'm1', confidence: 'exact', name: 'Chauvet SlimPAR 56' };

function setup(
  devices = [
    makeDevice({ uid: '4a50:00000001', startAddress: 1, label: 'Front wash', match: MATCH }),
    makeDevice({
      uid: '4a50:00000002',
      startAddress: 10,
      footprint: 7,
      manufacturer: undefined,
      model: undefined,
    }),
  ],
) {
  const fake = new FakeM7();
  fake.lines = [LINE];
  fake.devices.set(LINE.id, devices);
  return fake;
}

async function ready(socket: FakeSocket) {
  await waitFor(() => expect(socket.handlers.get('rdm')?.size ?? 0).toBeGreaterThan(0));
}

describe('RDM panel', () => {
  it('is an Admin panel', () => {
    expect(rdmPanel.id).toBe('rdm');
    expect(rdmPanel.permission).toBe('patch.edit');
  });

  it('shows the lines and an empty state without any', async () => {
    const fake = new FakeM7();
    renderM7(<Rdm {...props} />, { fake });
    expect(await screen.findByText('There is no RDM line.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Discover' })).toBeDisabled();
  });

  it('lists devices with address range, mode, profile match and badges', async () => {
    const fake = setup();
    const profile = makeProfile();
    const fixture = makeFixture(profile, { number: 1, name: 'Wash 1', universe: 1, address: 1 });
    fake.program.rig.profiles = [profile];
    fake.program.rig.fixtures = [fixture];
    fake.devices.set(LINE.id, [
      makeDevice({
        uid: 'a',
        startAddress: 1,
        footprint: 3,
        label: 'Front wash',
        match: MATCH,
        fixtureId: fixture.id,
      }),
      makeDevice({
        uid: 'b',
        startAddress: 3,
        footprint: 7,
        manufacturer: undefined,
        model: undefined,
        conflict: false,
      }),
    ]);
    renderM7(<Rdm {...props} />, { fake });
    const row = await screen.findByTestId('rdm-row-a');
    expect(row).toHaveTextContent('Chauvet DJ SlimPAR 56');
    expect(row).toHaveTextContent('Front wash');
    expect(screen.getByTestId('address-a')).toHaveTextContent('1–3');
    expect(row).toHaveTextContent('Chauvet SlimPAR 56');
    expect(row).toHaveTextContent('exact');
    await waitFor(() => expect(row).toHaveTextContent('Patched as Wash 1'));
    expect(within(row).getByLabelText('Mode of a')).toHaveValue('1');
    // 1-3 and 3-9 overlap: both rows are flagged; ids stand in for unknown names.
    const second = screen.getByTestId('rdm-row-b');
    expect(second).toHaveTextContent('0x4A50 0x1');
    expect(second).toHaveTextContent('No match');
    expect(row).toHaveTextContent('Address conflict');
    expect(second).toHaveTextContent('Address conflict');
  });

  it('discovers with live progress, then shows what was found', async () => {
    const fake = setup([]);
    let finish: (value: unknown) => void = () => undefined;
    fake.on('rdm.discover', () => new Promise((resolve) => (finish = resolve)));
    const view = renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByText(/No devices yet/);
    await ready(view.socket);
    await user.click(screen.getByRole('checkbox', { name: 'Full search' }));
    await user.click(screen.getByRole('button', { name: 'Discover' }));
    await waitFor(() => expect(fake.callsOf('rdm.discover')).toHaveLength(1));
    expect(fake.callsOf('rdm.discover')[0]?.input).toEqual({ lineId: 'sim-1', full: true });

    const progress = await screen.findByTestId('rdm-progress');
    expect(progress).toHaveTextContent('Searching… 0 devices found');
    expect(screen.getByRole('button', { name: 'Discover' })).toBeDisabled();
    act(() =>
      view.socket.emit('rdm', { type: 'progress', lineId: 'sim-1', found: 2, done: false }),
    );
    await waitFor(() => expect(progress).toHaveTextContent('Searching… 2 devices found'));

    act(() =>
      view.socket.emit('rdm', {
        type: 'device',
        lineId: 'sim-1',
        device: makeDevice({ uid: 'x1', startAddress: 5 }),
      }),
    );
    expect(await screen.findByTestId('rdm-row-x1')).toBeInTheDocument();

    const devices = [
      makeDevice({ uid: 'x1', startAddress: 5 }),
      makeDevice({ uid: 'x2', startAddress: 20 }),
    ];
    finish({ devices, added: ['x1', 'x2'], lost: [] });
    await waitFor(() => expect(screen.queryByTestId('rdm-progress')).not.toBeInTheDocument());
    expect(await screen.findByTestId('rdm-row-x2')).toBeInTheDocument();
    expect(screen.getByText('2 devices found (2 new, 0 gone)')).toBeInTheDocument();
  });

  it('follows devices that vanish', async () => {
    const fake = setup();
    const view = renderM7(<Rdm {...props} />, { fake });
    await screen.findByTestId('rdm-row-4a50:00000002');
    await ready(view.socket);
    act(() => view.socket.emit('rdm', { type: 'lost', lineId: 'sim-1', uid: '4a50:00000002' }));
    await waitFor(() =>
      expect(screen.queryByTestId('rdm-row-4a50:00000002')).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('rdm-row-4a50:00000001')).toBeInTheDocument();
  });

  it('toggles identify on and off', async () => {
    const fake = setup();
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    const row = await screen.findByTestId('rdm-row-4a50:00000001');
    const button = within(row).getByRole('button', { name: 'Identify' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    await user.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'true'));
    await user.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-pressed', 'false'));
    expect(fake.callsOf('rdm.identify').map((c) => c.input)).toEqual([
      { lineId: 'sim-1', uid: '4a50:00000001', on: true },
      { lineId: 'sim-1', uid: '4a50:00000001', on: false },
    ]);
  });

  it('edits the address with validation for the footprint and an overlap warning', async () => {
    const fake = setup();
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    const row = await screen.findByTestId('rdm-row-4a50:00000002');
    await user.click(within(row).getByRole('button', { name: 'Address…' }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('Start address');
    expect(input).toHaveValue(10);
    const save = within(dialog).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled(); // unchanged

    // 7 channels: the highest start address is 506.
    await user.clear(input);
    await user.type(input, '507');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Enter a whole number from 1 to 506.',
    );
    expect(save).toBeDisabled();
    await user.clear(input);
    await user.type(input, '0');
    expect(save).toBeDisabled();

    // 2..8 runs into the first device (1..3): a warning, not an error.
    await user.clear(input);
    await user.type(input, '2');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Front wash');
    expect(save).toBeEnabled();

    await user.clear(input);
    await user.type(input, '506');
    expect(
      within(dialog).getByText('The device will use addresses 506 to 512.'),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole('status')).not.toBeInTheDocument();
    await user.click(save);
    await waitFor(() => expect(fake.callsOf('rdm.setAddress')).toHaveLength(1));
    expect(fake.callsOf('rdm.setAddress')[0]?.input).toEqual({
      lineId: 'sim-1',
      uid: '4a50:00000002',
      address: 506,
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('warns when the new address overlaps patched fixtures', async () => {
    const fake = setup();
    const profile = makeProfile();
    fake.program.rig.profiles = [profile];
    fake.program.rig.fixtures = [
      makeFixture(profile, { number: 5, name: 'Spot 5', universe: 1, address: 100, modeIndex: 1 }),
    ];
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    const row = await screen.findByTestId('rdm-row-4a50:00000001');
    await user.click(within(row).getByRole('button', { name: 'Address…' }));
    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText('Start address');
    await user.clear(input);
    await user.type(input, '104');
    await waitFor(() => expect(within(dialog).getByRole('status')).toHaveTextContent('Spot 5'));
  });

  it('changes the personality and the label', async () => {
    const fake = setup();
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    const row = await screen.findByTestId('rdm-row-4a50:00000001');
    await user.selectOptions(within(row).getByLabelText('Mode of 4a50:00000001'), '2: 7-channel');
    await waitFor(() => expect(fake.callsOf('rdm.setPersonality')).toHaveLength(1));
    expect(fake.callsOf('rdm.setPersonality')[0]?.input).toEqual({
      lineId: 'sim-1',
      uid: '4a50:00000001',
      personality: 2,
    });

    await user.click(within(row).getByRole('button', { name: 'Label…' }));
    const dialog = await screen.findByRole('dialog');
    const label = within(dialog).getByLabelText('Label');
    expect(label).toHaveValue('Front wash');
    await user.clear(label);
    await user.type(label, 'Stage left');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('rdm.setLabel')).toHaveLength(1));
    expect(fake.callsOf('rdm.setLabel')[0]?.input).toEqual({
      lineId: 'sim-1',
      uid: '4a50:00000001',
      label: 'Stage left',
    });
  });

  it('expands a row to show sensors, status and lamp hours, and refreshes it', async () => {
    const fake = setup([
      makeDevice({
        uid: 'd1',
        softwareVersion: '1.4',
        lampHours: 812,
        sensors: [{ name: 'Temperature', value: 41, unit: '°C' }],
        status: [{ type: 'warning', text: 'Lamp near end of life' }],
      }),
    ]);
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    const row = await screen.findByTestId('rdm-row-d1');
    await user.click(within(row).getByRole('button', { name: 'Details' }));
    const details = await screen.findByTestId('details-d1');
    expect(details).toHaveTextContent('1.4');
    expect(details).toHaveTextContent('812');
    expect(details).toHaveTextContent('Temperature: 41 °C');
    expect(details).toHaveTextContent('Lamp near end of life');
    await user.click(within(details).getByRole('button', { name: 'Refresh details' }));
    await waitFor(() => expect(fake.callsOf('rdm.refresh')).toHaveLength(1));
    expect(fake.callsOf('rdm.refresh')[0]?.input).toEqual({ lineId: 'sim-1', uid: 'd1' });
  });

  it('patches the selected devices as new fixtures after a confirmation that lists the changes', async () => {
    const fake = setup([
      makeDevice({ uid: 'm1', startAddress: 1, match: MATCH }),
      makeDevice({ uid: 'm2', startAddress: 4, match: MATCH }),
      makeDevice({ uid: 'n1', startAddress: 8 }),
    ]);
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByTestId('rdm-row-m1');
    expect(
      screen.queryByRole('region', { name: 'Actions for selected devices' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Select all devices' }));
    const bar = screen.getByRole('region', { name: 'Actions for selected devices' });
    expect(bar).toHaveTextContent('3 devices selected');
    await user.click(within(bar).getByRole('button', { name: 'Patch as new fixtures' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('change-m1')).toHaveTextContent(
      'New Chauvet SlimPAR 56 fixture at universe 1, address 1',
    );
    expect(within(dialog).getByTestId('change-m2')).toHaveTextContent('address 4');
    expect(within(dialog).getByText(/no matching fixture profile/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Create 2 fixtures' }));
    await waitFor(() => expect(fake.callsOf('rdm.patch')).toHaveLength(1));
    expect(fake.callsOf('rdm.patch')[0]?.input).toEqual({
      lineId: 'sim-1',
      uids: ['m1', 'm2'],
      mode: 'create',
    });
    await waitFor(() =>
      expect(
        screen.queryByRole('region', { name: 'Actions for selected devices' }),
      ).not.toBeInTheDocument(),
    );
  });

  it('re-addresses devices to match the patch', async () => {
    const fake = setup();
    const profile = makeProfile();
    const wash = makeFixture(profile, { number: 1, name: 'Wash 1', universe: 1, address: 30 });
    const spot = makeFixture(profile, { number: 2, name: 'Spot 2', universe: 1, address: 10 });
    fake.program.rig.profiles = [profile];
    fake.program.rig.fixtures = [wash, spot];
    fake.devices.set(LINE.id, [
      makeDevice({ uid: 'w', startAddress: 1, fixtureId: wash.id }),
      makeDevice({ uid: 's', startAddress: 10, fixtureId: spot.id }),
    ]);
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByTestId('rdm-row-w');
    await waitFor(() =>
      expect(screen.getByTestId('rdm-row-w')).toHaveTextContent('Patched as Wash 1'),
    );
    await user.click(screen.getByRole('checkbox', { name: 'Select all devices' }));
    await user.click(screen.getByRole('button', { name: 'Re-address to match patch' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('change-w')).toHaveTextContent(
      'Wash 1: address 1 becomes 30',
    );
    expect(within(dialog).getByText(/already at the patched address/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Re-address 1 device' }));
    await waitFor(() => expect(fake.callsOf('rdm.patch')).toHaveLength(1));
    expect(fake.callsOf('rdm.patch')[0]?.input).toEqual({
      lineId: 'sim-1',
      uids: ['w'],
      mode: 'readdress',
    });
  });

  it('lets the operator pick another line and shows line errors', async () => {
    const fake = setup();
    fake.lines = [
      LINE,
      {
        id: 'usb',
        kind: 'enttec',
        name: 'Enttec Pro',
        universe: 2,
        status: 'error',
        error: 'Port busy',
      },
    ];
    fake.devices.set('usb', [makeDevice({ uid: 'u1' })]);
    renderM7(<Rdm {...props} />, { fake });
    const user = userEvent.setup();
    await screen.findByTestId('rdm-row-4a50:00000001');
    await user.selectOptions(screen.getByLabelText('RDM line'), 'usb');
    expect(await screen.findByTestId('rdm-row-u1')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Port busy');
  });
});
