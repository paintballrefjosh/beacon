import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENTTEC_LABEL,
  EnttecConnection,
  EnttecSink,
  EnttecSinkRdmLink,
  EnttecUsbPro,
  classifyEnttecPort,
  listEnttecDevices,
} from '../src/index.js';
import type {
  EnttecDeviceInfo,
  EnttecSinkMessage,
  SerialPortInfo,
  SinkCommandChannel,
} from '../src/index.js';
import { FakePort, rdmFrame } from './enttec-fake.js';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const device = (path: string, serialNumber: string): EnttecDeviceInfo => ({
  path,
  serialNumber,
  vendorId: '0403',
  productId: '6001',
  manufacturer: 'ENTTEC',
  match: 'known',
});

/** A little "USB bus": which devices are plugged in, and the fake ports opened so far. */
function bus() {
  const plugged: EnttecDeviceInfo[] = [];
  const opened: { path: string; port: FakePort }[] = [];
  return {
    plugged,
    opened,
    list: () => Promise.resolve([...plugged]),
    open: (path: string): Promise<EnttecUsbPro> => {
      if (!plugged.some((d) => d.path === path)) {
        return Promise.reject(new Error(`no such device ${path}`));
      }
      const port = new FakePort();
      port.onMessage = (m) => {
        if (m.label === ENTTEC_LABEL.getWidgetParameters) {
          port.push(ENTTEC_LABEL.getWidgetParameters, [44, 1, 9, 1, 40]);
        }
      };
      opened.push({ path, port });
      return Promise.resolve(new EnttecUsbPro(port, { now: () => Date.now() }));
    },
  };
}

describe('device discovery', () => {
  const ports: SerialPortInfo[] = [
    { path: '/dev/ttyS0' },
    { path: '/dev/ttyUSB0', vendorId: '0403', productId: '6001', serialNumber: 'AB1' },
    { path: '/dev/ttyUSB1', manufacturer: 'ENTTEC', vendorId: '0403', productId: '6001' },
    { path: '/dev/ttyACM0', vendorId: '2341', productId: '0043' },
    { path: 'COM4', manufacturer: 'DMXking.com' },
    { path: '/dev/ttyUSB2', vendorId: '0x0403', productId: '0x6001' },
  ];

  it('classifies known vendor strings and generic FTDI ids', () => {
    expect(classifyEnttecPort(ports[0] as SerialPortInfo)).toBeNull();
    expect(classifyEnttecPort(ports[1] as SerialPortInfo)?.match).toBe('ftdi');
    expect(classifyEnttecPort(ports[2] as SerialPortInfo)?.match).toBe('known');
    expect(classifyEnttecPort(ports[3] as SerialPortInfo)).toBeNull();
    expect(classifyEnttecPort(ports[4] as SerialPortInfo)?.match).toBe('known');
    expect(classifyEnttecPort(ports[5] as SerialPortInfo)?.match).toBe('ftdi');
  });

  it('lists candidates with known widgets first', async () => {
    const found = await listEnttecDevices(() => Promise.resolve(ports));
    expect(found.map((d) => d.path)).toEqual([
      '/dev/ttyUSB1',
      'COM4',
      '/dev/ttyUSB0',
      '/dev/ttyUSB2',
    ]);
  });

  it('works against the real serial port list (empty on machines without widgets)', async () => {
    vi.useRealTimers();
    const found = await listEnttecDevices();
    expect(Array.isArray(found)).toBe(true);
  });
});

describe('EnttecConnection', () => {
  it('connects by serial number, runs setup and forwards DMX', async () => {
    const b = bus();
    b.plugged.push(device('/dev/ttyUSB0', 'EN111'), device('/dev/ttyUSB1', 'EN222'));
    const setup = vi.fn(async (d: EnttecUsbPro) => {
      const p = d.getParameters();
      await vi.advanceTimersByTimeAsync(5);
      await p;
    });
    const conn = new EnttecConnection({ serialNumber: 'EN222', open: b.open, list: b.list, setup });
    await conn.start();
    expect(conn.connected).toBe(true);
    expect(conn.device?.path).toBe('/dev/ttyUSB1');
    expect(b.opened.map((o) => o.path)).toEqual(['/dev/ttyUSB1']);
    expect(setup).toHaveBeenCalledOnce();

    conn.sendDmx(new Uint8Array(512).fill(3));
    expect(b.opened[0]?.port.of(ENTTEC_LABEL.sendDmx)).toHaveLength(1);
    await conn.stop();
  });

  it('reconnects to the same serial number on a different port after unplugging', async () => {
    const b = bus();
    b.plugged.push(device('/dev/ttyUSB0', 'EN111'));
    const conn = new EnttecConnection({
      serialNumber: 'EN111',
      open: b.open,
      list: b.list,
      pollMs: 500,
    });
    const events: string[] = [];
    conn.on('connected', (_d, dev) => events.push(`up ${dev?.path}`));
    conn.on('disconnected', (r) => events.push(`down ${r}`));
    conn.on('error', (e) => events.push(`error ${e.message}`));
    await conn.start();

    // Unplug.
    b.plugged.length = 0;
    b.opened[0]?.port.emit('close');
    expect(conn.connected).toBe(false);
    conn.sendDmx(new Uint8Array(512)); // dropped, no throw
    expect(await conn.request(rdmFrame(1))).toBeNull();

    // Polling finds nothing for a while (the error is reported once, not every second).
    await vi.advanceTimersByTimeAsync(2000);
    expect(events.filter((e) => e.startsWith('error'))).toEqual(['error Enttec widget not found']);

    // Plugged back in under another name.
    b.plugged.push(device('/dev/ttyUSB3', 'EN111'));
    await vi.advanceTimersByTimeAsync(600);
    expect(conn.connected).toBe(true);
    expect(events.at(-1)).toBe('up /dev/ttyUSB3');
    conn.sendDmx(new Uint8Array(512));
    expect(b.opened[1]?.port.of(ENTTEC_LABEL.sendDmx)).toHaveLength(1);
    await conn.stop();
  });

  it('retries when setup fails and forwards driver DMX input', async () => {
    const b = bus();
    b.plugged.push(device('/dev/ttyUSB0', 'EN111'));
    let attempts = 0;
    const conn = new EnttecConnection({
      open: b.open,
      list: b.list,
      pollMs: 100,
      setup: () => {
        if (++attempts === 1) return Promise.reject(new Error('setup failed'));
        return Promise.resolve();
      },
    });
    conn.on('error', () => {});
    const frames: Uint8Array[] = [];
    conn.on('dmx', (s) => frames.push(s));
    await conn.start();
    expect(conn.connected).toBe(false);
    expect(b.opened[0]?.port.closeCount).toBe(1); // the half-set-up port was closed
    await vi.advanceTimersByTimeAsync(150);
    expect(conn.connected).toBe(true);
    b.opened[1]?.port.push(ENTTEC_LABEL.receivedDmx, [0, 0, 9]);
    expect(frames[0]?.[0]).toBe(9);
    await conn.stop();
  });

  it('uses a fixed path without listing, and stop() disconnects', async () => {
    const b = bus();
    b.plugged.push(device('/dev/ttyUSB7', 'EN9'));
    const list = vi.fn(b.list);
    const conn = new EnttecConnection({ path: '/dev/ttyUSB7', open: b.open, list });
    await conn.start();
    expect(list).not.toHaveBeenCalled();
    const down = vi.fn();
    conn.on('disconnected', down);
    await conn.stop();
    expect(down).toHaveBeenCalledWith('stopped');
    expect(conn.connected).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(b.opened).toHaveLength(1); // no reconnect after stop()
  });
});

describe('EnttecSink', () => {
  function makeSink(config: Partial<ConstructorParameters<typeof EnttecSink>[0]> = {}) {
    const b = bus();
    b.plugged.push(device('/dev/ttyUSB0', 'EN111'));
    const messages: EnttecSinkMessage[] = [];
    const sink = new EnttecSink(
      { universe: 3, serialNumber: 'EN111', ...config },
      { emit: (m) => messages.push(m), open: b.open, list: b.list },
    );
    return { b, sink, messages };
  }

  it('sends only its universe, reports status and applies parameters on connect', async () => {
    const { b, sink, messages } = makeSink({ params: { breakUnits: 20, refreshRate: 30 } });
    const opening = sink.open();
    await vi.advanceTimersByTimeAsync(5);
    await vi.advanceTimersByTimeAsync(5);
    await opening;
    expect(messages[0]).toMatchObject({
      kind: 'enttec-status',
      connected: true,
      serialNumber: 'EN111',
    });

    sink.send(1, new Uint8Array(512));
    sink.send(2, new Uint8Array(512));
    expect(b.opened[0]?.port.of(ENTTEC_LABEL.sendDmx)).toHaveLength(0);
    sink.send(3, new Uint8Array(512).fill(1));
    expect(b.opened[0]?.port.of(ENTTEC_LABEL.sendDmx)).toHaveLength(1);
    expect([...(b.opened[0]?.port.of(ENTTEC_LABEL.setWidgetParameters)[0]?.data ?? [])]).toEqual([
      0, 0, 20, 1, 30,
    ]);
    await sink.close();
  });

  it('opens even when the widget is missing, unless required', async () => {
    const b = bus();
    const messages: EnttecSinkMessage[] = [];
    const sink = new EnttecSink(
      { universe: 1, serialNumber: 'EN111' },
      { emit: (m) => messages.push(m), open: b.open, list: b.list },
    );
    await sink.open();
    sink.send(1, new Uint8Array(512)); // dropped silently
    expect(messages[0]).toMatchObject({ kind: 'enttec-status', connected: false });
    await sink.close();

    const strict = new EnttecSink(
      { universe: 1, serialNumber: 'EN111', required: true },
      { open: b.open, list: b.list },
    );
    await expect(strict.open()).rejects.toThrow(/could not be opened/);
  });

  it('reports DMX input as enttec-input messages, at most one per interval', async () => {
    const { b, sink, messages } = makeSink({
      input: { universe: 4, mode: 'onChange', maxRateHz: 10 },
    });
    const opening = sink.open();
    await vi.advanceTimersByTimeAsync(10);
    await opening;
    const port = b.opened[0]?.port;
    expect([...(port?.of(ENTTEC_LABEL.receiveDmxOnChange)[0]?.data ?? [])]).toEqual([1]);

    port?.push(ENTTEC_LABEL.receivedDmx, [0, 0, 1]);
    port?.push(ENTTEC_LABEL.receivedDmx, [0, 0, 2]);
    port?.push(ENTTEC_LABEL.receivedDmx, [0, 0, 3]);
    const inputs = () => messages.filter((m) => m.kind === 'enttec-input');
    expect(inputs()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(150);
    expect(inputs()).toHaveLength(2);
    const last = inputs()[1];
    expect(last?.kind === 'enttec-input' && last.universe === 4 && last.data[0] === 3).toBe(true);
    await sink.close();
  });

  it('runs RDM commands and answers with enttec-rdm-reply messages', async () => {
    const { b, sink, messages } = makeSink();
    const opening = sink.open();
    await vi.advanceTimersByTimeAsync(10);
    await opening;
    const port = b.opened[0]?.port as FakePort;
    const reply = rdmFrame(7, 30);
    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.sendRdm) setTimeout(() => port.push(5, [0, ...reply]), 5);
    };
    sink.onCommand({ kind: 'enttec-rdm', id: 1, op: 'request', frame: rdmFrame(7) });
    sink.onCommand({
      kind: 'enttec-rdm',
      id: 2,
      op: 'discovery',
      frame: rdmFrame(8),
      timeoutMs: 20,
    });
    sink.onCommand({ kind: 'something-else' });
    await vi.advanceTimersByTimeAsync(100);
    const replies = messages.filter((m) => m.kind === 'enttec-rdm-reply');
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ id: 1, frame: reply });
    expect(replies[1]).toMatchObject({ id: 2, frame: null });
    await sink.close();
  });
});

describe('EnttecSinkRdmLink', () => {
  it('turns RdmLink calls into sink commands and matches replies by id', async () => {
    const listeners: ((e: { payload: unknown }) => void)[] = [];
    const commands: { id: number; op: string; frame: Uint8Array; timeoutMs?: number }[] = [];
    const channel: SinkCommandChannel = {
      sendSinkCommand: (payload) => commands.push(payload as (typeof commands)[number]),
      on: (_event, listener) => {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
    };
    const link = new EnttecSinkRdmLink(channel, { timeoutMs: 50, replyGraceMs: 100 });
    const a = link.request(rdmFrame(1));
    const b = link.discoveryBranch(rdmFrame(2), 20);
    expect(commands.map((c) => [c.op, c.timeoutMs])).toEqual([
      ['request', 50],
      ['discovery', 20],
    ]);

    const frame = rdmFrame(1, 30);
    for (const l of listeners) {
      l({ payload: { kind: 'enttec-rdm-reply', id: commands[0]?.id, frame } });
      l({ payload: { kind: 'unrelated' } });
    }
    expect(await a).toEqual(frame);

    // No answer from the worker at all: gives up after timeout + grace.
    await vi.advanceTimersByTimeAsync(130);
    expect(await b).toBeNull();
    link.dispose();
    expect(listeners).toHaveLength(0);
  });
});
