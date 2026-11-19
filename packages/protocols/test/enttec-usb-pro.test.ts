import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENTTEC_LABEL, EnttecUsbPro, buildEnttecMessage } from '../src/index.js';
import type { EnttecDmxInfo, EnttecUsbProOptions } from '../src/index.js';
import { FakePort, rdmFrame } from './enttec-fake.js';
import { rampSlots } from './util.js';

function setup(options: EnttecUsbProOptions = {}) {
  const port = new FakePort();
  const dev = new EnttecUsbPro(port, { now: () => Date.now(), ...options });
  return { port, dev };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('EnttecUsbPro: DMX output', () => {
  it('writes an Output Only Send DMX message with start code 0', async () => {
    const { port, dev } = setup();
    dev.sendDmx(rampSlots());
    expect(port.written).toHaveLength(1);
    const [msg] = port.written;
    expect(msg?.label).toBe(ENTTEC_LABEL.sendDmx);
    expect(msg?.data).toHaveLength(513);
    expect(msg?.data[0]).toBe(0);
    expect([...(msg?.data.subarray(1, 4) ?? [])]).toEqual([0, 1, 2]);
    await dev.close();
  });

  it('keeps at most one pending frame: the latest wins while a write is in flight', async () => {
    const { port, dev } = setup();
    port.autoComplete = false;
    const frame = new Uint8Array(512);
    frame[0] = 1;
    dev.sendDmx(frame);
    expect(port.written).toHaveLength(1);
    for (let v = 2; v <= 50; v++) {
      frame[0] = v;
      dev.sendDmx(frame);
    }
    expect(port.written).toHaveLength(1); // nothing queued behind the busy write
    expect(dev.stats.framesCoalesced).toBe(48);

    port.autoComplete = true;
    port.completeWrites();
    await vi.advanceTimersByTimeAsync(100);
    expect(port.written).toHaveLength(2);
    expect(port.written[1]?.data[1]).toBe(50);
    await dev.close();
  });

  it('copies the caller data (the caller may reuse its buffer)', async () => {
    const { port, dev } = setup();
    port.autoComplete = false;
    const frame = new Uint8Array(512).fill(7);
    dev.sendDmx(new Uint8Array(512)); // in flight
    dev.sendDmx(frame); // pending
    frame.fill(9);
    port.autoComplete = true;
    port.completeWrites();
    await vi.advanceTimersByTimeAsync(100);
    expect(port.written[1]?.data[1]).toBe(7);
    await dev.close();
  });

  it('spaces frames by the minimum interval (rate cap and frame time)', async () => {
    const { port, dev } = setup({ maxRateHz: 40 });
    const frame = new Uint8Array(512);
    dev.sendDmx(frame);
    await vi.advanceTimersByTimeAsync(0);
    dev.sendDmx(frame); // too early: scheduled for 25 ms after the first
    await vi.advanceTimersByTimeAsync(10);
    expect(port.written).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(port.written).toHaveLength(2);
    // A burst of 100 sends within one interval produces one more write, not 100.
    for (let i = 0; i < 100; i++) dev.sendDmx(frame);
    await vi.advanceTimersByTimeAsync(30);
    expect(port.written).toHaveLength(3);
    await dev.close();
  });

  it('derives the minimum interval from break, MAB and refresh rate of the widget parameters', async () => {
    const { port, dev } = setup({ maxRateHz: 100 });
    // No parameters yet: 96 us + 10.67 us + 513 x 44 us ~ 22.7 ms for a full frame.
    expect(dev.minFrameIntervalMs(512)).toBeCloseTo(22.68, 1);
    expect(dev.minFrameIntervalMs(24)).toBeCloseTo(10, 0); // the 100 Hz cap dominates

    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.getWidgetParameters) {
        port.push(ENTTEC_LABEL.getWidgetParameters, [44, 1, 127, 20, 25]); // break 1355 us, 25 Hz
      }
    };
    const params = dev.getParameters();
    await vi.advanceTimersByTimeAsync(5);
    await params;
    expect(dev.minFrameIntervalMs(512)).toBeCloseTo(40, 5); // 25 packets/s dominates
    await dev.close();
  });

  it('pads short frames to the 24-slot minimum and ignores output after close', async () => {
    const { port, dev } = setup();
    dev.sendDmx(Uint8Array.of(1, 2, 3));
    expect(port.written[0]?.data).toHaveLength(25);
    await dev.close();
    dev.sendDmx(new Uint8Array(512));
    await vi.advanceTimersByTimeAsync(100);
    expect(port.written).toHaveLength(1);
  });

  it('reports write errors through the error event', async () => {
    const { port, dev } = setup();
    const errors: Error[] = [];
    dev.on('error', (e) => errors.push(e));
    port.write = (_data, callback) => {
      queueMicrotask(() => callback?.(new Error('boom')));
      return true;
    };
    dev.sendDmx(new Uint8Array(512));
    await vi.advanceTimersByTimeAsync(1);
    expect(errors.map((e) => e.message)).toEqual(['boom']);
    await dev.close();
  });
});

describe('EnttecUsbPro: widget queries', () => {
  it('reads the serial number', async () => {
    const { port, dev } = setup();
    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.getSerialNumber) {
        port.push(ENTTEC_LABEL.getSerialNumber, [0x56, 0x34, 0x12, 0x00]);
      }
    };
    const serial = dev.getSerialNumber();
    await vi.advanceTimersByTimeAsync(5);
    expect((await serial).text).toBe('00123456');
    expect(port.of(ENTTEC_LABEL.getSerialNumber)[0]?.data).toHaveLength(0);
    await dev.close();
  });

  it('reads parameters and writes new ones with clamping, keeping user config', async () => {
    const { port, dev } = setup();
    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.getWidgetParameters) {
        expect([...m.data]).toEqual([0, 0]);
        port.push(ENTTEC_LABEL.getWidgetParameters, [44, 1, 9, 1, 40, 0xaa]);
      }
    };
    const get = dev.getParameters();
    await vi.advanceTimersByTimeAsync(5);
    expect((await get).firmware).toEqual({ major: 1, minor: 44 });

    const set = dev.setParameters({ breakUnits: 3, refreshRate: 30 });
    await vi.advanceTimersByTimeAsync(5);
    const next = await set;
    expect(next).toMatchObject({ breakUnits: 9, mabUnits: 1, refreshRate: 30 });
    expect([...(port.of(ENTTEC_LABEL.setWidgetParameters)[0]?.data ?? [])]).toEqual([
      1, 0, 9, 1, 30, 0xaa,
    ]);
    await dev.close();
  });

  it('rejects a query that gets no answer', async () => {
    const { dev } = setup({ queryTimeoutMs: 100 });
    const serial = dev.getSerialNumber();
    const settled = expect(serial).rejects.toThrow(/timeout/);
    await vi.advanceTimersByTimeAsync(150);
    await settled;
    await dev.close();
  });

  it('serialises queries and holds DMX output back while one is outstanding', async () => {
    const { port, dev } = setup();
    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.getSerialNumber) {
        setTimeout(() => port.push(ENTTEC_LABEL.getSerialNumber, [1, 0, 0, 0]), 10);
      }
    };
    const a = dev.getSerialNumber();
    const b = dev.getSerialNumber();
    await vi.advanceTimersByTimeAsync(1);
    dev.sendDmx(new Uint8Array(512));
    await vi.advanceTimersByTimeAsync(5);
    expect(port.of(ENTTEC_LABEL.getSerialNumber)).toHaveLength(1);
    expect(port.of(ENTTEC_LABEL.sendDmx)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10);
    await a;
    await vi.advanceTimersByTimeAsync(10);
    await b;
    expect(port.of(ENTTEC_LABEL.getSerialNumber)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(port.of(ENTTEC_LABEL.sendDmx).length).toBeGreaterThan(0);
    await dev.close();
  });
});

describe('EnttecUsbPro: DMX input', () => {
  function frames(dev: EnttecUsbPro): { slots: Uint8Array; info: EnttecDmxInfo }[] {
    const out: { slots: Uint8Array; info: EnttecDmxInfo }[] = [];
    dev.on('dmx', (slots, info) => out.push({ slots, info }));
    return out;
  }

  it('emits 512-slot frames from Received DMX packets (zero padded), as copies', async () => {
    const { port, dev } = setup();
    const got = frames(dev);
    port.push(ENTTEC_LABEL.receivedDmx, [0, 0, 10, 20, 30]);
    port.push(ENTTEC_LABEL.receivedDmx, [0, 0, 11, 21]);
    expect(got).toHaveLength(2);
    expect(got[0]?.slots).toHaveLength(512);
    expect([...(got[0]?.slots.subarray(0, 4) ?? [])]).toEqual([10, 20, 30, 0]);
    expect(got[0]?.info).toEqual({ length: 3, status: 0, changeOfState: false });
    expect([...(got[1]?.slots.subarray(0, 4) ?? [])]).toEqual([11, 21, 0, 0]);
    expect(got[0]?.slots[0]).toBe(10); // the first frame was not overwritten
    expect(dev.stats.inputFrames).toBe(2);
    await dev.close();
  });

  it('emits once per serial chunk and survives fragmented delivery', async () => {
    const { port, dev } = setup();
    const got = frames(dev);
    const msg = buildEnttecMessage(ENTTEC_LABEL.receivedDmx, [0, 0, 1, 2, 3]);
    port.emit('data', Uint8Array.from(msg.subarray(0, 3)));
    expect(got).toHaveLength(0);
    port.emit('data', Uint8Array.from(msg.subarray(3)));
    expect(got).toHaveLength(1);
    port.emit('data', Uint8Array.from(Buffer.concat([msg, msg, msg])));
    expect(got).toHaveLength(2); // three messages in one chunk, one emission
    await dev.close();
  });

  it('counts overflow flags and filters start codes', async () => {
    const { port, dev } = setup();
    const got = frames(dev);
    const others: [number, number[]][] = [];
    dev.on('startCode', (sc, data) => others.push([sc, [...data]]));
    port.push(ENTTEC_LABEL.receivedDmx, [1, 0, 5]);
    port.push(ENTTEC_LABEL.receivedDmx, [0, 0xdd, 1, 2]); // per-address priority style code
    expect(got).toHaveLength(1);
    expect(got[0]?.info.status).toBe(1);
    expect(dev.stats.inputOverflows).toBe(1);
    expect(others).toEqual([[0xdd, [1, 2]]]);
    await dev.close();
  });

  it('accepts additional start codes when configured', async () => {
    const { port, dev } = setup({ startCodes: [0, 0xdd] });
    const got = frames(dev);
    port.push(ENTTEC_LABEL.receivedDmx, [0, 0xdd, 7]);
    expect(got).toHaveLength(1);
    await dev.close();
  });

  it('assembles change-of-state packets onto the last full frame', async () => {
    const { port, dev } = setup();
    const got = frames(dev);
    const full = new Array<number>(512).fill(0);
    full[0] = 100;
    full[1] = 101;
    port.push(ENTTEC_LABEL.receivedDmx, [0, 0, ...full]);
    // start 0, channels 1 and 9 changed
    port.push(ENTTEC_LABEL.changeOfState, [0, 0b10, 0b10, 0, 0, 0, 150, 90]);
    // start 8 (channel 64..), channel 64 changed
    port.push(ENTTEC_LABEL.changeOfState, [8, 0b1, 0, 0, 0, 0, 77]);
    expect(got).toHaveLength(3);
    const last = got[2]?.slots;
    expect(last?.[0]).toBe(100);
    expect(last?.[1]).toBe(150);
    expect(last?.[9]).toBe(90);
    expect(last?.[64]).toBe(77);
    expect(got[2]?.info.changeOfState).toBe(true);
    // Earlier emissions are unaffected copies.
    expect(got[0]?.slots[1]).toBe(101);
    await dev.close();
  });

  it('ignores malformed change-of-state packets', async () => {
    const { port, dev } = setup();
    const got = frames(dev);
    port.push(ENTTEC_LABEL.changeOfState, [0, 0b11, 0, 0, 0, 0, 1]);
    expect(got).toHaveLength(0);
    await dev.close();
  });

  it('switches the widget between always and on-change mode (label 8)', async () => {
    const { port, dev } = setup();
    const a = dev.setReceiveMode('onChange');
    await vi.advanceTimersByTimeAsync(1);
    await a;
    expect([...(port.of(ENTTEC_LABEL.receiveDmxOnChange)[0]?.data ?? [])]).toEqual([1]);
    expect(dev.receiveMode).toBe('onChange');
    const b = dev.setReceiveMode('always');
    await vi.advanceTimersByTimeAsync(1);
    await b;
    expect([...(port.of(ENTTEC_LABEL.receiveDmxOnChange)[1]?.data ?? [])]).toEqual([0]);
    await dev.close();
  });
});

describe('EnttecUsbPro: RDM link', () => {
  it('sends label 7 without the start code and resolves the reply that starts with 0xCC', async () => {
    const { port, dev } = setup();
    const reply = rdmFrame(5, 30);
    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.sendRdm) {
        setTimeout(() => port.push(ENTTEC_LABEL.receivedDmx, [0, ...reply]), 8);
      }
    };
    const request = rdmFrame(5);
    const result = dev.request(request);
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toEqual(reply);
    const sent = port.of(ENTTEC_LABEL.sendRdm)[0]?.data;
    expect(sent).toHaveLength(request.length - 1);
    expect(sent?.[0]).toBe(0x01); // sub start code: 0xCC was stripped
    expect(dev.stats).toMatchObject({ rdmTransactions: 1, rdmTimeouts: 0 });
    await dev.close();
  });

  it('can send the full frame when rdmStripStartCode is off', async () => {
    const { port, dev } = setup({ rdmStripStartCode: false });
    const result = dev.request(rdmFrame(1));
    await vi.advanceTimersByTimeAsync(60);
    await result;
    expect(port.of(ENTTEC_LABEL.sendRdm)[0]?.data[0]).toBe(0xcc);
    await dev.close();
  });

  it('rejects frames that do not start with 0xCC', async () => {
    const { dev } = setup();
    await expect(dev.request(Uint8Array.of(1, 2, 3))).rejects.toThrow(RangeError);
    await expect(dev.discoveryBranch(Uint8Array.of(0, 1))).rejects.toThrow(RangeError);
    await dev.close();
  });

  it('resolves null after the default 50 ms timeout and after a custom one', async () => {
    const { dev } = setup();
    let done = false;
    const a = dev.request(rdmFrame(1)).then((r) => {
      done = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(49);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await a).toBeNull();
    expect(dev.stats.rdmTimeouts).toBe(1);

    const b = dev.request(rdmFrame(2), 200);
    await vi.advanceTimersByTimeAsync(150);
    let settled = false;
    void b.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(60);
    expect(await b).toBeNull();
    await dev.close();
  });

  it('treats the widget no-response indications as null without waiting for the timeout', async () => {
    const { port, dev } = setup();
    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.sendRdm) port.push(ENTTEC_LABEL.rdmTimeout);
    };
    const a = dev.request(rdmFrame(1), 1000);
    await vi.advanceTimersByTimeAsync(1);
    expect(await a).toBeNull();

    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.sendRdm) port.push(ENTTEC_LABEL.sendRdm); // empty label 7 reply
    };
    const b = dev.request(rdmFrame(2), 1000);
    await vi.advanceTimersByTimeAsync(1);
    expect(await b).toBeNull();
    await dev.close();
  });

  it('ignores a late reply for an earlier transaction number', async () => {
    const { port, dev } = setup();
    // First request times out; its reply (TN 1) shows up while the second (TN 2) is waiting.
    const first = dev.request(rdmFrame(1));
    await vi.advanceTimersByTimeAsync(60);
    expect(await first).toBeNull();

    const second = dev.request(rdmFrame(2));
    await vi.advanceTimersByTimeAsync(5);
    port.push(ENTTEC_LABEL.receivedDmx, [0, ...rdmFrame(1, 26)]); // stray
    await vi.advanceTimersByTimeAsync(5);
    const good = rdmFrame(2, 28);
    port.push(ENTTEC_LABEL.receivedDmx, [0, ...good]);
    expect(await second).toEqual(good);
    await dev.close();
  });

  it('does not mistake DMX input for a reply while waiting', async () => {
    const { port, dev } = setup();
    const got: Uint8Array[] = [];
    dev.on('dmx', (s) => got.push(s));
    const request = dev.request(rdmFrame(3));
    await vi.advanceTimersByTimeAsync(5);
    port.push(ENTTEC_LABEL.receivedDmx, [0, 0, 1, 2, 3]); // start code 0: normal DMX
    await vi.advanceTimersByTimeAsync(5);
    expect(got).toHaveLength(1);
    const reply = rdmFrame(3, 25);
    port.push(ENTTEC_LABEL.receivedDmx, [0, ...reply]);
    expect(await request).toEqual(reply);
    await dev.close();
  });

  it('runs one transaction at a time, in order', async () => {
    const { port, dev } = setup();
    const order: string[] = [];
    port.onMessage = (m) => {
      if (m.label === ENTTEC_LABEL.sendRdm) {
        const tn = m.data[14]; // index 15 of the full frame, minus the stripped start code
        order.push(`tx${tn}`);
        setTimeout(() => port.push(ENTTEC_LABEL.receivedDmx, [0, ...rdmFrame(tn ?? 0, 24)]), 10);
      }
    };
    const results = [1, 2, 3].map((tn) => dev.request(rdmFrame(tn)).then((r) => r?.[15]));
    await vi.advanceTimersByTimeAsync(5);
    expect(order).toEqual(['tx1']); // the others wait for the first to finish
    await vi.advanceTimersByTimeAsync(50);
    expect(await Promise.all(results)).toEqual([1, 2, 3]);
    expect(order).toEqual(['tx1', 'tx2', 'tx3']);
    await dev.close();
  });

  it('pauses DMX output during a transaction and resumes it right after', async () => {
    const { port, dev } = setup();
    dev.sendDmx(new Uint8Array(512));
    await vi.advanceTimersByTimeAsync(0);
    expect(port.of(ENTTEC_LABEL.sendDmx)).toHaveLength(1);

    const request = dev.request(rdmFrame(4));
    await vi.advanceTimersByTimeAsync(1);
    const marker = new Uint8Array(512).fill(42);
    dev.sendDmx(marker); // arrives mid-transaction
    await vi.advanceTimersByTimeAsync(30);
    expect(port.of(ENTTEC_LABEL.sendDmx)).toHaveLength(1); // held back
    expect(port.of(ENTTEC_LABEL.sendRdm)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30); // timeout at 50 ms
    expect(await request).toBeNull();
    await vi.advanceTimersByTimeAsync(40);
    const dmx = port.of(ENTTEC_LABEL.sendDmx);
    expect(dmx).toHaveLength(2);
    expect(dmx[1]?.data[1]).toBe(42);
    await dev.close();
  });

  it('writes a DMX frame that is already due before starting the next queued transaction', async () => {
    const { port, dev } = setup();
    const a = dev.request(rdmFrame(1));
    const b = dev.request(rdmFrame(2));
    await vi.advanceTimersByTimeAsync(10);
    dev.sendDmx(new Uint8Array(512).fill(5));
    await vi.advanceTimersByTimeAsync(45); // a times out at 50
    await vi.advanceTimersByTimeAsync(10);
    expect(await a).toBeNull();
    // The pending frame went out between the two transactions, then b was written.
    const labels = port.written.map((m) => m.label);
    expect(labels.indexOf(ENTTEC_LABEL.sendDmx)).toBeGreaterThan(
      labels.indexOf(ENTTEC_LABEL.sendRdm),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(await b).toBeNull();
    await dev.close();
  });

  describe('discovery (label 11)', () => {
    const dub = (): Uint8Array => {
      const f = new Uint8Array(38);
      f[0] = 0xcc;
      f[1] = 0x01;
      return f;
    };

    it('returns the raw response bytes of a label 11 reply', async () => {
      const { port, dev } = setup();
      const response = [0xfe, 0xfe, 0xfe, 0xaa, 1, 2, 3];
      port.onMessage = (m) => {
        if (m.label === ENTTEC_LABEL.sendRdmDiscovery) {
          setTimeout(() => port.push(ENTTEC_LABEL.sendRdmDiscovery, response), 5);
        }
      };
      const result = dev.discoveryBranch(dub());
      await vi.advanceTimersByTimeAsync(10);
      expect([...((await result) ?? [])]).toEqual(response);
      expect(port.of(ENTTEC_LABEL.sendRdmDiscovery)[0]?.data[0]).toBe(0x01);
      await dev.close();
    });

    it('returns null for an empty label 11 reply, a label 12 timeout or no answer', async () => {
      const { port, dev } = setup();
      port.onMessage = (m) => {
        if (m.label === ENTTEC_LABEL.sendRdmDiscovery) port.push(ENTTEC_LABEL.sendRdmDiscovery);
      };
      const a = dev.discoveryBranch(dub(), 1000);
      await vi.advanceTimersByTimeAsync(1);
      expect(await a).toBeNull();

      port.onMessage = (m) => {
        if (m.label === ENTTEC_LABEL.sendRdmDiscovery) port.push(ENTTEC_LABEL.rdmTimeout);
      };
      const b = dev.discoveryBranch(dub(), 1000);
      await vi.advanceTimersByTimeAsync(1);
      expect(await b).toBeNull();

      port.onMessage = null;
      const c = dev.discoveryBranch(dub());
      await vi.advanceTimersByTimeAsync(60);
      expect(await c).toBeNull();
      await dev.close();
    });

    it('accepts a response delivered as a received packet with a 0xFE start code', async () => {
      const { port, dev } = setup();
      port.onMessage = (m) => {
        if (m.label === ENTTEC_LABEL.sendRdmDiscovery) {
          setTimeout(() => port.push(ENTTEC_LABEL.receivedDmx, [0, 0xfe, 0xfe, 0xaa, 9]), 5);
        }
      };
      const result = dev.discoveryBranch(dub());
      await vi.advanceTimersByTimeAsync(10);
      expect([...((await result) ?? [])]).toEqual([0xfe, 0xfe, 0xaa, 9]);
      await dev.close();
    });
  });
});

describe('EnttecUsbPro: lifecycle', () => {
  it('emits close once, resolves outstanding RDM transactions with null and stops output', async () => {
    const { port, dev } = setup();
    let closes = 0;
    dev.on('close', () => closes++);
    const request = dev.request(rdmFrame(1), 1000);
    await vi.advanceTimersByTimeAsync(1);
    port.emit('close'); // unplugged
    expect(await request).toBeNull();
    expect(closes).toBe(1);
    expect(dev.closed).toBe(true);
    await dev.close();
    expect(closes).toBe(1);
    expect(await dev.request(rdmFrame(2)).catch(() => 'rejected')).toBe('rejected');
  });

  it('forwards port errors and closes the port on close()', async () => {
    const { port, dev } = setup();
    const errors: string[] = [];
    dev.on('error', (e) => errors.push(e.message));
    port.emit('error', new Error('io error'));
    expect(errors).toEqual(['io error']);
    await dev.close();
    expect(port.closeCount).toBe(1);
  });

  it('does not throw for port errors nobody listens to', async () => {
    const { port, dev } = setup();
    expect(() => port.emit('error', new Error('x'))).not.toThrow();
    await dev.close();
  });
});
