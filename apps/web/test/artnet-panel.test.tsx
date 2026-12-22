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
import { artnetRequests } from '../src/workspace/artnet-request.js';
import type { ArtnetRequest } from '../src/workspace/artnet-request.js';
import { flagsOfPort, ageSeconds } from '../src/lib/artnet.js';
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
    override: null,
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
    alias: null,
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
    rdmCapable: true,
    supports15Bit: true,
    webConfig: true,
    dhcp: false,
    bindIndexes: [1],
    ports: [port()],
    excluded: false,
    mapped: true,
    receivesUnicast: true,
    ...overrides,
  };
}

function snapshot(overrides: Partial<ArtnetSnapshot> = {}): ArtnetSnapshot {
  return {
    at: '2026-11-24T10:00:00.000Z',
    polling: true,
    routing: true,
    pollIntervalMs: 3000,
    offlineAfterMissedPolls: 4,
    pollsSent: 10,
    targets: ['10.0.0.255'],
    error: null,
    universes: [1, 3],
    devices: [device()],
    overrides: [],
    flags: [],
    unmapped: 0,
    missing: [],
    ...overrides,
  };
}

const ID = 'aa:bb:cc:00:00:01';

const UNFED: ArtnetFlag = {
  id: `unfed:${ID}:1:1`,
  kind: 'port-unfed',
  severity: 'warning',
  message: 'Stage box port 2 listens to universe 5; Beacon sends it nothing',
  params: { name: 'Stage box', port: 2, universe: 5 },
  deviceId: ID,
  address: '10.0.0.5',
  port: 2,
  fixes: [{ kind: 'beacon-send', universe: 3, address: '10.0.0.5', portAddress: 4 }],
};

const UNFED_SNAPSHOT = snapshot({
  devices: [
    device({
      ports: [
        port(),
        port({ number: 2, slot: 1, portAddress: 4, address: '0:0:4', universe: 5, feeds: [] }),
      ],
    }),
  ],
  flags: [UNFED],
});

const OVERRIDE = {
  id: `${ID}/1/0`,
  deviceId: ID,
  bindIndex: 1,
  slot: 0,
  universe: 17,
  deviceName: 'Stage box',
  port: 1,
  present: true,
};

const OVERRIDDEN = snapshot({
  universes: [1, 17],
  devices: [
    device({
      ports: [port({ override: { universe: 17 }, feeds: [{ universe: 17, via: 'override' }] })],
    }),
  ],
  overrides: [OVERRIDE],
});

interface Calls {
  assign: ArtnetAssign[];
  commands: [string, unknown][];
  forget: string[];
  poll: number;
}

function setup(initial: ArtnetSnapshot) {
  const fake = new FakeM7();
  const calls: Calls = { assign: [], commands: [], forget: [], poll: 0 };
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
          return Promise.resolve({ mode: body.mode });
        },
        command: (def: { name: string }, input: unknown) => {
          calls.commands.push([def.name, input]);
          return Promise.resolve({});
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

/** Every card starts collapsed: open the one of a device to see its ports. */
async function expand(name = 'Stage box', user = userEvent.setup()) {
  await user.click(await screen.findByRole('button', { name: `Details of ${name}` }));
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
    expect(screen.queryByTestId('artnet-port-aa:bb:cc:00:00:01-1-output')).toBeNull();
    await expand();
    const card = await screen.findByTestId('artnet-device-aa:bb:cc:00:00:01');
    expect(within(card).getByText('Stage box')).toBeInTheDocument();
    expect(within(card).getByText('10.0.0.5')).toBeInTheDocument();
    expect(within(card).getAllByText('ENTTEC').length).toBeGreaterThan(0);
    expect(within(card).getByTestId('artnet-port-universe')).toHaveTextContent('Universe 1');
    expect(within(card).getByTestId('artnet-port-beacon')).toHaveTextContent(
      'Beacon universe 1 (unicast)',
    );
    expect(within(card).queryByText('Overridden')).toBeNull();
    expect(screen.getByTestId('artnet-all-good')).toBeInTheDocument();
    expect(screen.getByTestId('artnet-summary')).toHaveTextContent('1 of 1 online');
  });

  it('says so when Beacon sends a port nothing, and words the flag itself', async () => {
    setup(UNFED_SNAPSHOT);
    await expand();
    const flag = await screen.findByTestId(`artnet-flag-${UNFED.id}`);
    expect(flag).toHaveTextContent(
      'Stage box port 2 listens to universe 5; Beacon sends it nothing.',
    );
    expect(within(flag).getByRole('button', { name: 'Send universe 3 as 0:0:4' })).toBeVisible();
    const row = screen.getByTestId(`artnet-port-${ID}-2-output`);
    expect(row).toHaveTextContent('Beacon sends nothing');
    expect(row).toHaveAttribute('data-flagged', 'true');
    expect(screen.queryByTestId('artnet-all-good')).toBeNull();
  });

  it('fixes a flag in one click by changing what Beacon sends', async () => {
    const user = userEvent.setup();
    const { calls } = setup(UNFED_SNAPSHOT);
    const flag = await screen.findByTestId(`artnet-flag-${UNFED.id}`);
    await user.click(within(flag).getByRole('button', { name: 'Send universe 3 as 0:0:4' }));
    await waitFor(() => expect(calls.assign).toHaveLength(1));
    expect(calls.assign[0]).toEqual({
      mode: 'beacon',
      universe: 3,
      address: '10.0.0.5',
      portAddress: 4,
    });
  });

  it('shows both universes of an overridden port, in words, and clears the override', async () => {
    const user = userEvent.setup();
    const { calls } = setup(OVERRIDDEN);
    await expand('Stage box', user);
    const row = await screen.findByTestId(`artnet-port-${ID}-1-output`);
    expect(within(row).getByTestId('artnet-port-universe')).toHaveTextContent(
      'Override: universe 17 · Node: universe 1',
    );
    expect(within(row).getByText('Overridden')).toBeVisible();
    expect(row).toHaveAttribute('data-overridden', 'true');
    expect(row).toHaveTextContent('Beacon universe 17 (override)');
    await user.click(within(row).getByTestId('artnet-override-clear'));
    await waitFor(() => expect(calls.commands).toHaveLength(1));
    expect(calls.commands[0]).toEqual([
      'artnet.clearOverride',
      { deviceId: ID, bindIndex: 1, slot: 0 },
    ]);
  });

  it('overrides the universe of one port', async () => {
    const user = userEvent.setup();
    const { calls } = setup(snapshot());
    await expand('Stage box', user);
    await user.click(
      await screen.findByRole('button', { name: /Override the universe of port 1/ }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('The node is not changed.');
    const universe = within(dialog).getByLabelText('Universe to send');
    await user.clear(universe);
    await user.type(universe, '3');
    // Universe 3 already has an Art-Net output: nothing to add.
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    await user.click(within(dialog).getByTestId('artnet-override-submit'));
    await waitFor(() => expect(calls.commands).toHaveLength(1));
    expect(calls.commands[0]).toEqual([
      'artnet.setOverride',
      { deviceId: ID, bindIndex: 1, slot: 0, universe: 3 },
    ]);
    expect(calls.assign).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers to add the missing Art-Net output of an override universe', async () => {
    const user = userEvent.setup();
    const { calls } = setup(snapshot());
    await expand('Stage box', user);
    await user.click(
      await screen.findByRole('button', { name: /Override the universe of port 1/ }),
    );
    const dialog = await screen.findByRole('dialog');
    const universe = within(dialog).getByLabelText('Universe to send');
    await user.clear(universe);
    await user.type(universe, '17');
    const add = within(dialog).getByRole('checkbox', {
      name: 'Also add an Art-Net output for universe 17',
    });
    expect(add).toBeChecked();
    await user.click(add);
    expect(dialog).toHaveTextContent('the port would get nothing');
    await user.click(add);
    await user.click(within(dialog).getByTestId('artnet-override-submit'));
    await waitFor(() => expect(calls.commands).toHaveLength(1));
    expect(calls.assign).toEqual([{ mode: 'add-output', universe: 17 }]);
  });

  it('offers no override for a device Beacon does not send to', async () => {
    setup(
      snapshot({ devices: [device({ style: 'controller', excluded: true, ports: [port()] })] }),
    );
    const card = await screen.findByTestId(`artnet-device-${ID}`);
    expect(card).toHaveTextContent('Not sent to automatically');
    expect(within(card).queryByTestId('artnet-override-open')).toBeNull();
  });

  it('lists the nodes that are not mapped first, and maps one', async () => {
    const user = userEvent.setup();
    const other = 'aa:bb:cc:00:00:02';
    const { calls } = setup(
      snapshot({
        unmapped: 1,
        devices: [
          device({ id: other, ip: '10.0.0.6', shortName: 'New box', mapped: false }),
          device(),
        ],
      }),
    );
    const unmapped = await screen.findByTestId('artnet-unmapped');
    expect(unmapped).toHaveTextContent('Not mapped (1)');
    expect(within(unmapped).getByTestId(`artnet-device-${other}`)).toBeVisible();
    expect(within(unmapped).queryByTestId(`artnet-device-${ID}`)).toBeNull();
    expect(
      within(screen.getByTestId('artnet-mapped')).getByTestId(`artnet-device-${ID}`),
    ).toBeVisible();
    await user.click(within(unmapped).getByRole('button', { name: 'Map New box' }));
    await waitFor(() => expect(calls.commands[0]).toEqual(['artnet.mapNode', { deviceId: other }]));
  });

  it('unmaps a mapped node', async () => {
    const user = userEvent.setup();
    const { calls } = setup(snapshot());
    await user.click(await screen.findByRole('button', { name: 'Unmap Stage box' }));
    await waitFor(() => expect(calls.commands[0]).toEqual(['artnet.unmapNode', { deviceId: ID }]));
  });

  it('lists the overrides of ports that are away, and clears them', async () => {
    const user = userEvent.setup();
    const { calls } = setup(
      snapshot({ devices: [], overrides: [{ ...OVERRIDE, present: false }] }),
    );
    const away = await screen.findByTestId('artnet-away');
    expect(away).toHaveTextContent('Stage box port 1: universe 17');
    await user.click(within(away).getByRole('button', { name: /Clear the override of port 1/ }));
    await waitFor(() => expect(calls.commands[0]?.[0]).toBe('artnet.clearOverride'));
  });

  it('says so when automatic routing is off', async () => {
    setup({ ...OVERRIDDEN, routing: false });
    await expand();
    expect(await screen.findByTestId('artnet-routing-off')).toBeVisible();
    expect(screen.getByTestId(`artnet-port-${ID}-1-output`)).toHaveTextContent(
      'Override not applied',
    );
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
            variant: 'auto',
            message: 'Stage box (10.0.0.5) is offline',
            params: { name: 'Stage box', ip: '10.0.0.5', universes: '1' },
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
    await expand('Stage box', user);
    await user.click(within(card).getByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(calls.forget).toEqual(['aa:bb:cc:00:00:01']));
  });

  it('shows a node under the name given in Beacon, and lets an Admin set and remove it', async () => {
    const user = userEvent.setup();
    const { calls } = setup(snapshot({ devices: [device({ shortName: 'CR041R' })] }));
    const card = await screen.findByTestId(`artnet-device-${ID}`);
    // Nothing but the header until the card is opened.
    expect(within(card).queryByTestId('artnet-alias-form')).toBeNull();
    await expand('CR041R', user);
    const input = within(card).getByTestId('artnet-alias-input');
    expect(input).toHaveAttribute('placeholder', 'CR041R');
    expect(within(card).getByTestId('artnet-alias-save')).toBeDisabled();
    await user.type(input, '  Truss left ');
    await user.click(within(card).getByTestId('artnet-alias-save'));
    await waitFor(() =>
      expect(calls.commands).toEqual([['artnet.setAlias', { deviceId: ID, alias: 'Truss left' }]]),
    );
  });

  it('shows the alias in place of the name, with the name on the node in the details', async () => {
    const user = userEvent.setup();
    const { calls } = setup(
      snapshot({ devices: [device({ shortName: 'CR041R', alias: 'Truss left' })] }),
    );
    const card = await screen.findByTestId(`artnet-device-${ID}`);
    expect(within(card).getByRole('heading', { name: 'Truss left' })).toBeVisible();
    await expand('Truss left', user);
    expect(within(card).getByText('CR041R')).toBeVisible();
    expect(within(card).getByTestId('artnet-alias-input')).toHaveValue('Truss left');
    await user.click(within(card).getByTestId('artnet-alias-clear'));
    await waitFor(() =>
      expect(calls.commands).toEqual([['artnet.setAlias', { deviceId: ID, alias: null }]]),
    );
  });

  it('follows the live snapshots of the artnet topic', async () => {
    const view = setup(snapshot());
    await screen.findByTestId('artnet-all-good');
    await waitFor(() => expect(view.socket.handlers.get('artnet')?.size ?? 0).toBeGreaterThan(0));
    act(() => view.socket.emit('artnet', UNFED_SNAPSHOT));
    expect(await screen.findByTestId(`artnet-flag-${UNFED.id}`)).toBeVisible();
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
  it('links the Discover section to the Art-Net devices window', async () => {
    const user = userEvent.setup();
    const fake = new FakeM7();
    const original = fake.client;
    Object.defineProperty(fake, 'client', {
      value: (): BeaconClient =>
        Object.assign(original(), {
          getOutputs: () =>
            Promise.resolve({ frameRateHz: 44, artnetDiscovery: true, universes: [] }),
          outputInterfaces: () => Promise.resolve([]),
        }),
    });
    const Outputs = outputSettingsSection.component;
    renderM7(<Outputs />, { fake });
    const requests: ArtnetRequest[] = [];
    const stop = artnetRequests.subscribe((request) => requests.push(request));
    await user.click(await screen.findByTestId('open-artnet-devices'));
    stop();
    expect(requests).toEqual([{}]);
  });
});

describe('Art-Net helpers', () => {
  it('finds the flags of one output port', () => {
    const dev = device();
    expect(flagsOfPort([UNFED], dev, { number: 2, direction: 'output' })).toEqual([UNFED]);
    expect(flagsOfPort([UNFED], dev, { number: 1, direction: 'output' })).toEqual([]);
    expect(flagsOfPort([UNFED], dev, { number: 2, direction: 'input' })).toEqual([]);
  });

  it('counts the age on from the snapshot that reported it', () => {
    expect(ageSeconds(1000, 5000, 5000)).toBe(1);
    expect(ageSeconds(1000, 5000, 7400)).toBe(3);
    expect(ageSeconds(0, 5000, 4000)).toBe(0);
  });
});
