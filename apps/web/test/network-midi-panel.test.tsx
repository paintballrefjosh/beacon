import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { networkMidiSection } from '../src/panels/network-midi.js';
import { FakeM7, renderM7 } from './m7-helpers.js';

const Screen = networkMidiSection.component;

const ports = (networkMidi: Record<string, unknown>) => ({
  midi: { available: true, inputs: ['Network: ProPresenter'], outputs: [] },
  osc: { available: true, addresses: ['192.168.1.20'] },
  networkMidi: { waiting: [], ...networkMidi },
});

describe('Setup > Network MIDI', () => {
  it('is a Setup section for admins', () => {
    expect(networkMidiSection).toMatchObject({ group: 'setup', permission: 'system.settings' });
  });

  it('is off by default, and the switch turns it on', async () => {
    const fake = new FakeM7();
    fake.ports = ports({ enabled: false, listening: false, port: 5004, name: 'Beacon', peers: [] });
    renderM7(<Screen />, { fake });
    const section = await screen.findByTestId('network-midi');
    expect(within(section).queryByTestId('network-midi-status')).toBeNull();
    await userEvent.setup().click(within(section).getByRole('checkbox', { name: /Network MIDI/ }));
    await waitFor(() => expect(fake.callsOf('settings.update')).toHaveLength(1));
    expect(fake.callsOf('settings.update')[0]?.input).toEqual({ 'midi.network.enabled': true });
  });

  it('disables the switch while another program holds the port, and offers another port', async () => {
    const fake = new FakeM7();
    fake.ports = ports({
      enabled: false,
      listening: false,
      port: 5004,
      name: 'Beacon',
      portInUse: true,
      peers: [],
    });
    renderM7(<Screen />, { fake });
    const taken = await screen.findByTestId('network-midi-port-taken');
    expect(taken).toHaveTextContent('already listening on port 5004 or 5005');
    expect(taken).toHaveTextContent('rtpMIDI');
    const section = screen.getByTestId('network-midi');
    const toggle = within(section).getByRole('checkbox', { name: /Network MIDI/ });
    expect(toggle).toBeDisabled();

    const user = userEvent.setup();
    const port = within(section).getByLabelText('Port');
    await user.clear(port);
    await user.type(port, '5006');
    await user.click(within(section).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fake.callsOf('settings.update')).toHaveLength(1));
    expect(fake.callsOf('settings.update')[0]?.input).toEqual({
      'midi.network.name': 'Beacon',
      'midi.network.port': 5006,
    });
  });

  it('keeps the switch usable when the port is free', async () => {
    const fake = new FakeM7();
    fake.ports = ports({
      enabled: false,
      listening: false,
      port: 5004,
      name: 'Beacon',
      portInUse: false,
      peers: [],
    });
    renderM7(<Screen />, { fake });
    const section = await screen.findByTestId('network-midi');
    await waitFor(() =>
      expect(within(section).getByRole('checkbox', { name: /Network MIDI/ })).toBeEnabled(),
    );
    expect(screen.queryByTestId('network-midi-port-taken')).toBeNull();
  });

  it('says where to connect and lists the computers that did', async () => {
    const fake = new FakeM7();
    fake.ports = ports({
      enabled: true,
      listening: true,
      port: 5004,
      name: 'Beacon',
      peers: [{ portName: 'Network: ProPresenter', name: 'ProPresenter', address: '192.168.1.30' }],
    });
    renderM7(<Screen />, { fake });
    const status = await screen.findByTestId('network-midi-status');
    expect(status).toHaveTextContent('connect to "Beacon" at 192.168.1.20:5004');
    const peers = within(status).getByRole('list', { name: 'Connected computers' });
    expect(peers).toHaveTextContent('ProPresenter');
    expect(peers).toHaveTextContent('192.168.1.30');
  });

  it('shows why it is not listening', async () => {
    const fake = new FakeM7();
    fake.ports = ports({
      enabled: true,
      listening: false,
      port: 5004,
      name: 'Beacon',
      error: 'bind EADDRINUSE 0.0.0.0:5004',
      peers: [],
    });
    renderM7(<Screen />, { fake });
    expect(await screen.findByTestId('network-midi-error')).toHaveTextContent(
      'not listening on port 5004',
    );
    expect(screen.getByTestId('network-midi-error')).toHaveTextContent('EADDRINUSE');
  });

  it('lets an Admin allow a computer that is waiting', async () => {
    const fake = new FakeM7();
    fake.ports = ports({
      enabled: true,
      listening: true,
      port: 5004,
      name: 'Beacon',
      peers: [],
      waiting: [{ name: 'ProPresenter', address: '192.168.1.30' }],
    });
    renderM7(<Screen />, { fake });
    const allow = await screen.findByRole('button', {
      name: 'Allow ProPresenter at 192.168.1.30',
    });
    await userEvent.setup().click(allow);
    await waitFor(() => expect(fake.callsOf('settings.update')).toHaveLength(1));
    expect(fake.callsOf('settings.update')[0]?.input).toEqual({
      'midi.network.allowed': [{ name: 'ProPresenter', address: '192.168.1.30' }],
    });
  });
});
