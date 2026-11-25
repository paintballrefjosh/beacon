import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type {
  ArtnetAssign,
  ArtnetDeviceView,
  ArtnetFlag,
  ArtnetPortView,
  ArtnetSnapshot,
} from '@beacon/core';
import type { BeaconClient } from '@beacon/client';
import { artnetDevicesPanel } from '../src/panels/artnet-devices.js';
import { outputSettingsSection } from '../src/panels/output-settings.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { pageRequests } from '../src/workspace/page-request.js';
import type { PageRequest } from '../src/workspace/page-request.js';
import { flagsOfPort, portsMovedWith, ageSeconds } from '../src/lib/artnet.js';
import { FakeM7, renderM7 } from './m7-helpers.js';

const props = {} as PanelProps;
const Panel = artnetDevicesPanel.component;

function port(overrides: Partial<ArtnetPortView> = {}): ArtnetPortView {
  return {
    number: 1,
    slot: 0,
    bindIndex: 1,
    direction: 'output',
    protocol: 'dmx',
    portAddress: 0,
    address: '0:0:0',
    universe: 1,
    active: true,
    merging: false,
    shortCircuit: false,
    mergeMode: 'htp',
    sacn: false,
    disabled: false,
    receiveErrors: false,
    feeds: [{ universe: 1, via: 'unicast' }],
    ...overrides,
  };
}

function device(overrides: Partial<ArtnetDeviceView> = {}): ArtnetDeviceView {
  return {
    id: 'aa:bb:cc:00:00:01',
    ip: '10.0.0.5',
    mac: 'aa:bb:cc:00:00:01',
    shortName: 'Stage box',
    longName: 'Stage left DMX box',
    nodeReport: '#0001 [0000] ok',
    firmware: '1.2',
    oem: 0x00ff,
    estaManufacturer: 0x454e,
    manufacturer: 'ENTTEC',
    style: 'node',
    online: true,
    lastSeenAt: '2026-11-24T10:00:00.000Z',
    ageMs: 1000,
    missedPolls: 0,
    remoteConfig: 'network',
    rdmCapable: true,
    supports15Bit: true,
    webConfig: true,
    dhcp: false,
    bindIndexes: [1],
    ports: [port()],
    configuredInBeacon: true,
    ...overrides,
  };
}

function snapshot(overrides: Partial<ArtnetSnapshot> = {}): ArtnetSnapshot {
  return {
    at: '2026-11-24T10:00:00.000Z',
    polling: true,
    pollIntervalMs: 3000,
    offlineAfterMissedPolls: 4,
    pollsSent: 10,
    targets: ['10.0.0.255'],
    error: null,
    devices: [device()],
    flags: [],
    missing: [],
    ...overrides,
  };
}

const MISMATCH: ArtnetFlag = {
  id: 'universe-mismatch:aa:bb:cc:00:00:01:2',
  kind: 'universe-mismatch',
  severity: 'warning',
  message: 'Port 2 is set to universe 5 on the device; Beacon sends universe 3 to it',
  deviceId: 'aa:bb:cc:00:00:01',
  address: '10.0.0.5',
  port: 2,
  fixes: [
    { kind: 'beacon-send', universe: 3, address: '10.0.0.5', portAddress: 4 },
    {
      kind: 'node-program',
      deviceId: 'aa:bb:cc:00:00:01',
      bindIndex: 1,
      slot: 1,
      port: 2,
      portAddress: 2,
      universe: 3,
    },
  ],
};

const MISMATCHED = snapshot({
  devices: [
    device({
      ports: [
        port(),
        port({
          number: 2,
          slot: 1,
          portAddress: 4,
          address: '0:0:4',
          universe: 5,
          feeds: [],
        }),
      ],
    }),
  ],
  flags: [MISMATCH],
});

interface Calls {
  assign: ArtnetAssign[];
  forget: string[];
  poll: number;
}

function setup(initial: ArtnetSnapshot, verified = true) {
  const fake = new FakeM7();
  const calls: Calls = { assign: [], forget: [], poll: 0 };
  const original = fake.client;
  Object.defineProperty(fake, 'client', {
    value: (): BeaconClient =>
      Object.assign(original(), {
        artnetDevices: () => Promise.resolve(structuredClone(initial)),
        artnetPoll: () => {
          calls.poll += 1;
          return Promise.resolve(structuredClone(initial));
        },
        artnetAssign: (body: ArtnetAssign) => {
          calls.assign.push(body);
          return Promise.resolve({
            mode: body.mode,
            verified: body.mode === 'node' ? verified : null,
          });
        },
        artnetForget: (id: string) => {
          calls.forget.push(id);
          return Promise.resolve(snapshot({ devices: [] }));
        },
      }),
  });
  const view = renderM7(<Panel {...props} />, { fake });
  return { ...view, calls };
}

describe('Art-Net Devices panel', () => {
  it('is a singleton panel for output configuration', () => {
    expect(artnetDevicesPanel.id).toBe('artnetDevices');
    expect(artnetDevicesPanel.permission).toBe('output.configure');
    expect(artnetDevicesPanel.singleton).toBe(true);
  });

  it('shows an empty state before any device answers', async () => {
    setup(snapshot({ devices: [] }));
    expect(await screen.findByTestId('artnet-empty')).toHaveTextContent(
      'No Art-Net devices have answered yet.',
    );
  });

  it('lists a device with its ports and what Beacon sends each', async () => {
    setup(snapshot());
    const card = await screen.findByTestId('artnet-device-aa:bb:cc:00:00:01');
    expect(within(card).getByText('Stage box')).toBeInTheDocument();
    expect(within(card).getByText('10.0.0.5')).toBeInTheDocument();
    expect(within(card).getByText('ENTTEC')).toBeInTheDocument();
    expect(within(card).getByTestId('artnet-port-universe')).toHaveTextContent('Universe 1');
    expect(within(card).getByTestId('artnet-port-beacon')).toHaveTextContent(
      'Beacon universe 1 (unicast)',
    );
    expect(screen.getByTestId('artnet-all-good')).toBeInTheDocument();
    expect(screen.getByTestId('artnet-summary')).toHaveTextContent('1 of 1 online');
  });

  it('says so when Beacon sends a port nothing, and lists the mismatch with its fixes', async () => {
    setup(MISMATCHED);
    const flag = await screen.findByTestId(`artnet-flag-${MISMATCH.id}`);
    expect(flag).toHaveTextContent(MISMATCH.message);
    expect(within(flag).getByRole('button', { name: 'Send universe 3 as 0:0:4' })).toBeVisible();
    expect(within(flag).getByRole('button', { name: 'Set port 2 to universe 3' })).toBeVisible();
    const row = screen.getByTestId('artnet-port-aa:bb:cc:00:00:01-2-output');
    expect(row).toHaveTextContent('Beacon sends nothing');
    expect(row).toHaveAttribute('data-flagged', 'true');
    expect(screen.queryByTestId('artnet-all-good')).toBeNull();
  });

  it('fixes a mismatch in one click by changing what Beacon sends', async () => {
    const user = userEvent.setup();
    const { calls } = setup(MISMATCHED);
    const flag = await screen.findByTestId(`artnet-flag-${MISMATCH.id}`);
    await user.click(within(flag).getByRole('button', { name: 'Send universe 3 as 0:0:4' }));
    await waitFor(() => expect(calls.assign).toHaveLength(1));
    expect(calls.assign[0]).toEqual({
      mode: 'beacon',
      universe: 3,
      address: '10.0.0.5',
      portAddress: 4,
    });
  });

  it('asks before it programs a node, and only then sends the request', async () => {
    const user = userEvent.setup();
    const { calls } = setup(MISMATCHED);
    const flag = await screen.findByTestId(`artnet-flag-${MISMATCH.id}`);
    await user.click(within(flag).getByRole('button', { name: 'Set port 2 to universe 3' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('This changes the device');
    expect(calls.assign).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Change the device' }));
    await waitFor(() => expect(calls.assign).toHaveLength(1));
    expect(calls.assign[0]).toEqual({
      mode: 'node',
      deviceId: 'aa:bb:cc:00:00:01',
      bindIndex: 1,
      slot: 1,
      portAddress: 2,
      confirm: true,
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('does not program anything when the confirmation is cancelled', async () => {
    const user = userEvent.setup();
    const { calls } = setup(MISMATCHED);
    const flag = await screen.findByTestId(`artnet-flag-${MISMATCH.id}`);
    await user.click(within(flag).getByRole('button', { name: 'Set port 2 to universe 3' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(calls.assign).toHaveLength(0);
  });

  it('tells the operator when the node ignored the request', async () => {
    const user = userEvent.setup();
    setup(MISMATCHED, false);
    const flag = await screen.findByTestId(`artnet-flag-${MISMATCH.id}`);
    await user.click(within(flag).getByRole('button', { name: 'Set port 2 to universe 3' }));
    await user.click(await screen.findByRole('button', { name: 'Change the device' }));
    expect(
      await screen.findByText('Stage box did not take the change. Set it on the device.'),
    ).toBeVisible();
  });

  it('offers to program a node only when it accepts remote changes', async () => {
    const user = userEvent.setup();
    setup(snapshot({ devices: [device({ remoteConfig: 'panel' })] }));
    await user.click(await screen.findByRole('button', { name: /Assign a universe to port 1/ }));
    const dialog = await screen.findByRole('dialog');
    const node = within(dialog).getByRole('radio', { name: /Set the port on the device/ });
    expect(node).toBeDisabled();
    expect(dialog).toHaveTextContent('set on the device itself');
  });

  it('assigns a universe to a port by changing what Beacon sends', async () => {
    const user = userEvent.setup();
    const { calls } = setup(snapshot());
    await user.click(await screen.findByRole('button', { name: /Assign a universe to port 1/ }));
    const dialog = await screen.findByRole('dialog');
    const universe = within(dialog).getByLabelText('Beacon universe');
    await user.clear(universe);
    await user.type(universe, '7');
    await user.click(within(dialog).getByTestId('artnet-assign-submit'));
    await waitFor(() => expect(calls.assign).toHaveLength(1));
    // The port keeps its address on the device; Beacon sends universe 7 as that address.
    expect(calls.assign[0]).toEqual({
      mode: 'beacon',
      universe: 7,
      address: '10.0.0.5',
      portAddress: 0,
    });
  });

  it('shows an offline device and lets it be forgotten', async () => {
    const user = userEvent.setup();
    const { calls } = setup(
      snapshot({
        devices: [device({ online: false, missedPolls: 5, ageMs: 20000 })],
        flags: [
          {
            id: 'node-offline:aa:bb:cc:00:00:01',
            kind: 'node-offline',
            severity: 'warning',
            message: 'Stage box (10.0.0.5) went offline',
            deviceId: 'aa:bb:cc:00:00:01',
            address: '10.0.0.5',
            port: null,
            fixes: [],
          },
        ],
      }),
    );
    const card = await screen.findByTestId('artnet-device-aa:bb:cc:00:00:01');
    expect(within(card).getByRole('img', { name: 'Offline' })).toBeInTheDocument();
    expect(within(card).getByTestId('artnet-seen')).toHaveTextContent(
      'offline: no answer for 5 polls',
    );
    await user.click(within(card).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(calls.forget).toEqual(['aa:bb:cc:00:00:01']));
  });

  it('follows the live snapshots of the artnet topic', async () => {
    const view = setup(snapshot());
    await screen.findByTestId('artnet-all-good');
    await waitFor(() => expect(view.socket.handlers.get('artnet')?.size ?? 0).toBeGreaterThan(0));
    act(() => view.socket.emit('artnet', MISMATCHED));
    expect(await screen.findByTestId(`artnet-flag-${MISMATCH.id}`)).toBeVisible();
    act(() => view.socket.emit('artnet', snapshot({ devices: [] })));
    expect(await screen.findByTestId('artnet-empty')).toBeVisible();
  });

  it('polls on request', async () => {
    const user = userEvent.setup();
    const { calls } = setup(snapshot());
    await user.click(await screen.findByTestId('artnet-poll'));
    await waitFor(() => expect(calls.poll).toBe(1));
  });

  it('reports why polling cannot run', async () => {
    setup(snapshot({ error: 'The Art-Net port 6454 is in use', polling: false }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The Art-Net port 6454 is in use');
  });
});

describe('Setup > Outputs', () => {
  it('links the Discover section to the Art-Net Devices panel on the Patch page', async () => {
    const user = userEvent.setup();
    const fake = new FakeM7();
    const original = fake.client;
    Object.defineProperty(fake, 'client', {
      value: (): BeaconClient =>
        Object.assign(original(), {
          getOutputs: () => Promise.resolve({ frameRateHz: 44, universes: [] }),
          outputInterfaces: () => Promise.resolve([]),
        }),
    });
    const Outputs = outputSettingsSection.component;
    renderM7(<Outputs />, { fake });
    const requests: PageRequest[] = [];
    const stop = pageRequests.subscribe((request) => requests.push(request));
    await user.click(await screen.findByTestId('open-artnet-devices'));
    stop();
    expect(requests).toEqual([{ page: 'patch', panel: 'artnetDevices' }]);
  });
});

describe('Art-Net helpers', () => {
  it('finds the flags of one output port', () => {
    const dev = device();
    expect(flagsOfPort([MISMATCH], dev, { number: 2, direction: 'output' })).toEqual([MISMATCH]);
    expect(flagsOfPort([MISMATCH], dev, { number: 1, direction: 'output' })).toEqual([]);
    expect(flagsOfPort([MISMATCH], dev, { number: 2, direction: 'input' })).toEqual([]);
  });

  it('names the ports that move along when net or sub-net change', () => {
    const dev = device({
      ports: [
        port({ number: 1, slot: 0, portAddress: 0 }),
        port({ number: 2, slot: 1, portAddress: 1 }),
        port({ number: 3, slot: 0, bindIndex: 2, portAddress: 2 }),
      ],
    });
    const first = dev.ports[0] as ArtnetPortView;
    // Same net and sub-net: only the universe nibble changes, nothing else moves.
    expect(portsMovedWith(dev, first, 5)).toEqual([]);
    // Another sub-net: the other output on that bind moves too.
    expect(portsMovedWith(dev, first, 0x10)).toEqual([2]);
  });

  it('counts the age on from the snapshot that reported it', () => {
    expect(ageSeconds(1000, 5000, 5000)).toBe(1);
    expect(ageSeconds(1000, 5000, 7400)).toBe(3);
    expect(ageSeconds(0, 5000, 4000)).toBe(0);
  });
});
