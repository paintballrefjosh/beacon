import { createSocket } from 'node:dgram';
import type { Socket } from 'node:dgram';
import {
  decodeControl,
  decodeRtpMidi,
  encodeRtpMidi,
  encodeSession,
  encodeSync,
} from '@beacon/surfaces';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeMidiDriver } from '../src/surfaces/fake-midi-driver.js';
import { NetworkMidiService, withNetworkMidi } from '../src/surfaces/network-midi-driver.js';
import { MAX_PEERS, MAX_WAITING, NetworkMidiSession } from '../src/surfaces/network-midi.js';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/** Try ports until a pair is free (the session needs port and port + 1). */
async function openSession(
  now?: () => number,
  isAllowed?: (name: string, address: string) => boolean,
): Promise<NetworkMidiSession> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = 20000 + 2 * Math.floor(Math.random() * 20000);
    const session = new NetworkMidiSession({
      port,
      bindHost: '127.0.0.1',
      name: 'Beacon',
      ...(now ? { now } : {}),
      ...(isAllowed ? { isAllowed } : {}),
    });
    try {
      await session.open();
      cleanups.push(() => session.close());
      return session;
    } catch {
      // taken: try another
    }
  }
  throw new Error('no free UDP port pair');
}

/** A peer like ProPresenter: two sockets, and a queue of what it received. */
async function peer() {
  const bind = () =>
    new Promise<{ socket: Socket; received: Uint8Array[] }>((resolve) => {
      const socket = createSocket('udp4');
      const received: Uint8Array[] = [];
      socket.on('message', (data) => received.push(new Uint8Array(data)));
      socket.bind(0, '127.0.0.1', () => resolve({ socket, received }));
    });
  const control = await bind();
  const data = await bind();
  cleanups.push(() => {
    control.socket.close();
    data.socket.close();
  });
  const send = (end: typeof control, bytes: Uint8Array, port: number) =>
    new Promise<void>((resolve) => end.socket.send(bytes, port, '127.0.0.1', () => resolve()));
  const next = async (end: typeof control) => {
    for (let i = 0; i < 100 && end.received.length === 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    const packet = end.received.shift();
    if (!packet) throw new Error('nothing received');
    return packet;
  };
  return { control, data, send, next };
}

async function join(session: NetworkMidiSession, name = 'ProPresenter', ssrc = 0x1234) {
  const p = await peer();
  await p.send(p.control, encodeSession({ command: 'IN', token: 7, ssrc, name }), session.port);
  expect(decodeControl(await p.next(p.control))).toMatchObject({
    command: 'OK',
    token: 7,
    name: 'Beacon',
  });
  await p.send(p.data, encodeSession({ command: 'IN', token: 8, ssrc, name }), session.port + 1);
  expect(decodeControl(await p.next(p.data))).toMatchObject({ command: 'OK', token: 8 });
  return p;
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};

describe('Network MIDI session (RTP-MIDI)', () => {
  it('accepts an invitation on both ports and lists the peer as a MIDI port', async () => {
    const session = await openSession();
    let changes = 0;
    session.onChange(() => changes++);
    await join(session);
    expect(session.peers()).toEqual([
      { portName: 'Network: ProPresenter', name: 'ProPresenter', address: '127.0.0.1' },
    ]);
    expect(changes).toBe(1);
  });

  it('delivers the MIDI it receives to the opened input, and answers clock sync', async () => {
    const session = await openSession();
    const p = await join(session);
    const got: number[][] = [];
    session.openInput('Network: ProPresenter', (bytes) => got.push([...bytes]));
    await p.send(
      p.data,
      encodeRtpMidi({
        ssrc: 0x1234,
        sequence: 1,
        timestamp: 0,
        message: Uint8Array.of(0x90, 60, 127),
      }),
      session.port + 1,
    );
    await until(() => got.length === 1);
    expect(got).toEqual([[0x90, 60, 127]]);

    await p.send(
      p.data,
      encodeSync({ ssrc: 0x1234, count: 0, timestamps: [55n, 0n, 0n] }),
      session.port + 1,
    );
    const answer = decodeControl(await p.next(p.data));
    expect(answer).toMatchObject({ type: 'sync', count: 1 });
    expect(answer?.type === 'sync' ? answer.timestamps[0] : null).toBe(55n);
  });

  it('sends feedback to the peer', async () => {
    const session = await openSession();
    const p = await join(session);
    session.openOutput('Network: ProPresenter').send(Uint8Array.of(0xb0, 1, 2));
    const packet = decodeRtpMidi(await p.next(p.data));
    expect(packet?.messages.map((m) => [...m])).toEqual([[0xb0, 1, 2]]);
  });

  it('forgets a peer that says goodbye, or goes silent', async () => {
    let clock = 0;
    const session = await openSession(() => clock);
    const p = await join(session);
    await p.send(
      p.control,
      encodeSession({ command: 'BY', token: 0, ssrc: 0x1234, name: '' }),
      session.port,
    );
    await until(() => session.peers().length === 0);

    await join(session, 'Other', 0x99);
    expect(session.portNames()).toEqual(['Network: Other']);
    clock = 61_000;
    session.sweepNow();
    expect(session.peers()).toEqual([]);
  });

  it('refuses a data-port invitation without the control one first', async () => {
    const session = await openSession();
    const p = await peer();
    await p.send(
      p.data,
      encodeSession({ command: 'IN', token: 3, ssrc: 5, name: 'X' }),
      session.port + 1,
    );
    expect(decodeControl(await p.next(p.data))).toMatchObject({ command: 'NO', token: 3 });
  });
});

describe('which computers may connect', () => {
  const invite = (name: string, ssrc: number) =>
    encodeSession({ command: 'IN', token: 7, ssrc, name });

  it('lists an unknown computer as waiting, and lets it in once allowed', async () => {
    const allowed = new Set<string>();
    const session = await openSession(undefined, (name) => allowed.has(name));
    const p = await peer();
    await p.send(p.control, invite('Laptop', 1), session.port);
    await until(() => session.waiting().length === 1);
    expect(session.waiting()).toEqual([{ name: 'Laptop', address: '127.0.0.1' }]);
    expect(p.control.received).toHaveLength(0); // no answer: it keeps trying
    expect(session.peers()).toEqual([]);

    allowed.add('Laptop');
    session.applyAllowed();
    expect(session.waiting()).toEqual([]);
    await join(session, 'Laptop', 1);
    expect(session.portNames()).toEqual(['Network: Laptop']);

    allowed.clear();
    session.applyAllowed();
    expect(session.peers()).toEqual([]);
  });

  it('limits how many computers connect or wait', async () => {
    const session = await openSession();
    for (let i = 1; i <= MAX_PEERS; i++) await join(session, `PC ${i}`, i);
    const p = await peer();
    await p.send(p.control, invite('One too many', 99), session.port);
    await new Promise((r) => setTimeout(r, 50));
    expect(p.control.received).toHaveLength(0);
    expect(session.peers()).toHaveLength(MAX_PEERS);

    const closed = await openSession(undefined, () => false);
    for (let i = 1; i <= MAX_WAITING + 3; i++)
      await p.send(p.control, invite(`PC ${i}`, i), closed.port);
    await until(() => closed.waiting().at(-1)?.name === `PC ${MAX_WAITING + 3}`);
    expect(closed.waiting()).toHaveLength(MAX_WAITING);
  });
});

describe('the MIDI driver with Network MIDI', () => {
  it('adds the network peers to the machine ports and opens them through the session', async () => {
    const probe = await openSession();
    const port = probe.port;
    probe.close();
    const service = new NetworkMidiService();
    cleanups.push(() => service.close());
    const driver = withNetworkMidi(new FakeMidiDriver(['APC mini']), service);
    let changed = 0;
    const stop = driver.watchPorts(() => changed++);
    cleanups.push(stop);

    await service.configure({ enabled: true, port, name: 'Beacon', bindHost: '127.0.0.1' });
    expect(service.status()).toMatchObject({ enabled: true, listening: true, peers: [] });
    const session = service.session;
    if (!session) throw new Error('not listening');
    await join(session);
    expect(driver.listPorts().inputs).toEqual(['APC mini', 'Network: ProPresenter']);
    expect(changed).toBeGreaterThan(0);
    const got: number[][] = [];
    driver.openInput('Network: ProPresenter', (bytes) => got.push([...bytes]));
    expect(service.status().peers).toHaveLength(1);

    await service.configure({ enabled: false, port, name: 'Beacon', bindHost: '127.0.0.1' });
    expect(service.status().listening).toBe(false);
    expect(driver.listPorts().inputs).toEqual(['APC mini']);
  });

  it('reports a port it cannot open instead of throwing', async () => {
    const taken = await openSession();
    const service = new NetworkMidiService();
    cleanups.push(() => service.close());
    await service.configure({
      enabled: true,
      port: taken.port,
      name: 'Beacon',
      bindHost: '127.0.0.1',
    });
    expect(service.status()).toMatchObject({ enabled: true, listening: false });
    expect(service.status().error).toMatch(/EADDRINUSE/);
  });
});

describe('a port another program holds', () => {
  it('is reported while off, and not once the session is on', async () => {
    const other = await openSession(); // stands in for macOS Network MIDI / rtpMIDI
    const service = new NetworkMidiService();
    cleanups.push(() => service.close());
    await service.configure({
      enabled: false,
      port: other.port,
      name: 'Beacon',
      bindHost: '127.0.0.1',
    });
    await service.checkPort();
    expect(service.status()).toMatchObject({ enabled: false, portInUse: true });

    other.close();
    await new Promise((r) => setTimeout(r, 1100)); // the check runs at most once a second
    await service.checkPort();
    expect(service.status().portInUse).toBe(false);

    await service.configure({
      enabled: true,
      port: other.port,
      name: 'Beacon',
      bindHost: '127.0.0.1',
    });
    await service.checkPort();
    expect(service.status().listening).toBe(true);
    expect(service.status().portInUse).toBeUndefined();
  });

  it('counts the data port (the next one) too', async () => {
    const checked: number[] = [];
    const service = new NetworkMidiService(undefined, (port) => {
      checked.push(port);
      return Promise.resolve(port !== 6001);
    });
    await service.configure({ enabled: false, port: 6000, name: 'Beacon', bindHost: '127.0.0.1' });
    await service.checkPort();
    expect(checked).toEqual([6000, 6001]);
    expect(service.status().portInUse).toBe(true);
  });
});

describe('Network MIDI in the server', () => {
  it('turns on with settings.update, and a computer that joins runs a cuelist GO', async () => {
    const { surfaceHarness, makeCuelists, addApc, applyCuelistPlayback } =
      await import('./surfaces-helpers.js');
    const { disposeAll } = await import('./helpers.js');
    cleanups.push(() => void disposeAll());
    const h = await surfaceHarness();
    const probe = await openSession();
    const port = probe.port;
    probe.close();

    await h.ok('settings.update', { 'midi.network.enabled': true, 'midi.network.port': port });
    const ports = async () =>
      (
        await h.get<{
          midi: { inputs: string[] };
          networkMidi?: { listening: boolean; peers: unknown[] };
        }>('/surfaces/ports')
      ).body;
    for (let i = 0; i < 100 && !(await ports()).networkMidi?.listening; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await ports()).networkMidi).toMatchObject({ enabled: true, listening: true, port });

    await makeCuelists(h, 2);
    const surface = await addApc(h, {
      name: 'ProPresenter',
      templateId: 'akai-apc-mini-mk2',
      midi: { inputName: 'Network: ProPresenter' },
    });
    await applyCuelistPlayback(h, surface.id);

    const p = await peer();
    await p.send(
      p.control,
      encodeSession({ command: 'IN', token: 1, ssrc: 77, name: 'ProPresenter' }),
      port,
    );
    await p.next(p.control);
    await p.send(
      p.data,
      encodeSession({ command: 'IN', token: 2, ssrc: 77, name: 'ProPresenter' }),
      port + 1,
    );
    await p.next(p.data);
    expect((await ports()).midi.inputs).toContain('Network: ProPresenter');

    const connected = async () =>
      (await h.get<{ id: string; status: { connected: boolean } }[]>('/surfaces')).body.find(
        (s) => s.id === surface.id,
      )?.status.connected === true;
    for (let i = 0; i < 100 && !(await connected()); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(await connected()).toBe(true);

    // Column 2's GO pad (note 1) from the network.
    for (const [sequence, bytes] of [
      [1, [0x90, 1, 127]],
      [2, [0x80, 1, 0]],
    ] as const) {
      await p.send(
        p.data,
        encodeRtpMidi({ ssrc: 77, sequence, timestamp: 0, message: Uint8Array.from(bytes) }),
        port + 1,
      );
    }
    const active = async () => {
      h.server.services.program.ensureFresh();
      return (
        await h.get<{ cuelists: { number: number; activeCueNumber: string | null }[] }>('/playback')
      ).body.cuelists.find((l) => l.number === 2)?.activeCueNumber;
    };
    for (let i = 0; i < 200 && (await active()) !== '1'; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(await active()).toBe('1');
    expect(h.server.services.system.audit.query({ command: 'cuelist.go' })[0]?.actor).toMatchObject(
      {
        kind: 'surface',
        id: surface.id,
      },
    );
  });
});
