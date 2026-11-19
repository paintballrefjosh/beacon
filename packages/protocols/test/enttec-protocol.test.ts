import { describe, expect, it } from 'vitest';
import {
  ENTTEC_LABEL,
  EnttecParser,
  applyChangeOfState,
  buildEnttecMessage,
  buildSetParametersData,
  dmxFrameMicroseconds,
  encodeEnttecMessage,
  encodeSendDmx,
  parseReceivedDmx,
  parseSerialNumber,
  parseWidgetParameters,
} from '../src/index.js';
import { bytes, rampSlots, repeat } from './util.js';

interface Seen {
  label: number;
  data: number[];
}

function collector(): { parser: EnttecParser; seen: Seen[] } {
  const seen: Seen[] = [];
  const parser = new EnttecParser((label, data) => {
    seen.push({ label, data: [...data] });
  });
  return { parser, seen };
}

describe('Enttec message encoding', () => {
  it('frames label and little-endian length around the data', () => {
    expect([...buildEnttecMessage(10)]).toEqual([0x7e, 10, 0, 0, 0xe7]);
    expect([...buildEnttecMessage(3, [1, 2, 3])]).toEqual([0x7e, 3, 3, 0, 1, 2, 3, 0xe7]);
    const long = buildEnttecMessage(6, new Uint8Array(513));
    expect([long[2], long[3]]).toEqual([0x01, 0x02]); // 513 = 0x0201
    expect(long.length).toBe(518);
    expect(long[517]).toBe(0xe7);
  });

  it('rejects labels and data out of range', () => {
    const into = new Uint8Array(700);
    expect(() => encodeEnttecMessage(into, 256)).toThrow(RangeError);
    expect(() => encodeEnttecMessage(into, 6, new Uint8Array(601))).toThrow(RangeError);
    expect(() => encodeEnttecMessage(new Uint8Array(4), 6)).toThrow(RangeError);
  });

  it('encodes Output Only Send DMX with start code 0, padding short frames to 24 slots', () => {
    const into = new Uint8Array(518).fill(0xaa);
    const n = encodeSendDmx(into, rampSlots());
    expect(n).toBe(518);
    expect([...into.subarray(0, 5)]).toEqual([0x7e, 6, 0x01, 0x02, 0]);
    expect([...into.subarray(5, 8)]).toEqual([0, 1, 2]);
    expect(into[516]).toBe(255); // slot 512 = 511 & 0xff
    expect(into[517]).toBe(0xe7);

    const short = encodeSendDmx(into, bytes(9, 8, 7));
    expect(short).toBe(5 + 1 + 24);
    expect([...into.subarray(4, 9)]).toEqual([0, 9, 8, 7, 0]);
    expect(into[short - 1]).toBe(0xe7);

    // Longer than 512 is clamped, an explicit length wins over the array length.
    expect(encodeSendDmx(into, new Uint8Array(600))).toBe(518);
    expect(encodeSendDmx(into, rampSlots(), 100)).toBe(5 + 1 + 100);
  });
});

describe('EnttecParser', () => {
  it('parses back-to-back messages in one chunk', () => {
    const { parser, seen } = collector();
    parser.push(
      Buffer.concat([
        buildEnttecMessage(5, [0, 0, 1, 2]),
        buildEnttecMessage(10, [1, 2, 3, 4]),
        buildEnttecMessage(12),
      ]),
    );
    expect(seen).toEqual([
      { label: 5, data: [0, 0, 1, 2] },
      { label: 10, data: [1, 2, 3, 4] },
      { label: 12, data: [] },
    ]);
    expect(parser.stats).toEqual({ messages: 3, garbageBytes: 0, badFrames: 0 });
  });

  it('reassembles a message split at every possible byte boundary', () => {
    const message = buildEnttecMessage(5, [0, 0, ...rampSlots().subarray(0, 40)]);
    for (let cut = 1; cut < message.length; cut++) {
      const { parser, seen } = collector();
      parser.push(message.subarray(0, cut));
      expect(seen).toHaveLength(0);
      parser.push(message.subarray(cut));
      expect(seen).toHaveLength(1);
      expect(seen[0]?.data).toHaveLength(42);
    }
  });

  it('parses byte by byte', () => {
    const { parser, seen } = collector();
    for (const b of Buffer.concat([buildEnttecMessage(3, [9]), buildEnttecMessage(10, [1])])) {
      parser.push(Uint8Array.of(b));
    }
    expect(seen.map((m) => m.label)).toEqual([3, 10]);
  });

  it('skips garbage before, between and after messages', () => {
    const { parser, seen } = collector();
    parser.push(
      Buffer.concat([
        bytes(1, 2, 3, 0xe7, 0xe7),
        buildEnttecMessage(10, [1, 2, 3, 4]),
        bytes(0xff, 0x00),
        buildEnttecMessage(12),
        bytes(9, 9),
      ]),
    );
    expect(seen.map((m) => m.label)).toEqual([10, 12]);
    expect(parser.stats.garbageBytes).toBe(9);
  });

  it('resynchronises after a false start byte inside garbage and a corrupt end byte', () => {
    const { parser, seen } = collector();
    // A stray 0x7E followed by a plausible header whose end byte is wrong swallows only one byte.
    const bad = Buffer.from(buildEnttecMessage(5, [1, 2, 3]));
    bad[bad.length - 1] = 0x00;
    parser.push(Buffer.concat([bad, buildEnttecMessage(10, [4, 3, 2, 1])]));
    expect(seen).toEqual([{ label: 10, data: [4, 3, 2, 1] }]);
    expect(parser.stats.badFrames).toBeGreaterThan(0);
  });

  it('finds a real message inside the span a bogus long frame claims', () => {
    const { parser, seen } = collector();
    // 0x7E, label, length 100: the real message that follows is inside the claimed body.
    parser.push(Buffer.concat([bytes(0x7e, 5, 100, 0), buildEnttecMessage(10, [1, 2, 3, 4])]));
    parser.push(Buffer.from(repeat(0, 120)));
    expect(seen).toEqual([{ label: 10, data: [1, 2, 3, 4] }]);
  });

  it('drops a frame with an impossible length (> 600) and carries on', () => {
    const { parser, seen } = collector();
    parser.push(Buffer.concat([bytes(0x7e, 6, 0xff, 0xff), buildEnttecMessage(12)]));
    expect(seen).toEqual([{ label: 12, data: [] }]);
    expect(parser.stats.badFrames).toBe(1);
  });

  it('handles data containing the delimiter bytes', () => {
    const { parser, seen } = collector();
    parser.push(buildEnttecMessage(5, [0, 0, 0x7e, 0xe7, 0x7e, 5, 0, 0, 0xe7]));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.data).toEqual([0, 0, 0x7e, 0xe7, 0x7e, 5, 0, 0, 0xe7]);
  });

  it('handles a chunk larger than its internal buffer and keeps working afterwards', () => {
    const { parser, seen } = collector();
    const many = Buffer.concat(
      Array.from({ length: 50 }, () => buildEnttecMessage(5, new Uint8Array(514))),
    );
    parser.push(many);
    expect(seen).toHaveLength(50);
    parser.push(buildEnttecMessage(10, [1, 2, 3, 4]));
    expect(seen).toHaveLength(51);
  });

  it('reset() forgets a partial message', () => {
    const { parser, seen } = collector();
    parser.push(buildEnttecMessage(10, [1, 2, 3, 4]).subarray(0, 5));
    parser.reset();
    parser.push(buildEnttecMessage(12));
    expect(seen).toEqual([{ label: 12, data: [] }]);
  });
});

describe('Enttec payload helpers', () => {
  it('parses widget parameters', () => {
    const p = parseWidgetParameters(bytes(44, 1, 9, 1, 40, 0xaa, 0xbb));
    expect(p).toEqual({
      firmware: { major: 1, minor: 44 },
      breakUnits: 9,
      mabUnits: 1,
      refreshRate: 40,
      userConfig: Uint8Array.of(0xaa, 0xbb),
    });
    expect(parseWidgetParameters(bytes(1, 2))).toBeNull();
  });

  it('builds Set Widget Parameters data, clamping to the widget limits', () => {
    expect([
      ...buildSetParametersData({
        breakUnits: 2,
        mabUnits: 0,
        refreshRate: 99,
        userConfig: Uint8Array.of(7, 8),
      }),
    ]).toEqual([2, 0, 9, 1, 40, 7, 8]);
    expect([
      ...buildSetParametersData({
        breakUnits: 500,
        mabUnits: 500,
        refreshRate: 0,
        userConfig: new Uint8Array(0),
      }),
    ]).toEqual([0, 0, 127, 127, 0]);
  });

  it('computes the DMX frame time from break, MAB and slot count', () => {
    // break 9 units (96 us) + MAB 1 unit (10.67 us) + 513 bytes x 44 us
    expect(dmxFrameMicroseconds(9, 1, 512)).toBeCloseTo(96.03 + 10.67 + 22572, 1);
  });

  it('parses the serial number as reversed hex', () => {
    expect(parseSerialNumber(bytes(0x56, 0x34, 0x12, 0x00))).toEqual({
      bytes: Uint8Array.of(0x56, 0x34, 0x12, 0),
      text: '00123456',
    });
    expect(parseSerialNumber(bytes(1, 2))).toBeNull();
  });

  it('parses received DMX', () => {
    const p = parseReceivedDmx(bytes(1, 0, 5, 6));
    expect(p?.status).toBe(1);
    expect(p?.startCode).toBe(0);
    expect([...(p?.slots ?? [])]).toEqual([5, 6]);
    expect(parseReceivedDmx(bytes(0))).toBeNull();
  });

  it('applies change-of-state packets (start byte, 40-bit mask, one byte per set bit)', () => {
    const frame = new Uint8Array(512);
    // start 0: channels 0..39. Mask byte 0 = 0b00000101 -> ch 0 and 2; byte 2 bit 7 -> ch 23.
    expect(applyChangeOfState(frame, bytes(0, 0b101, 0, 0x80, 0, 0, 11, 22, 33))).toBe(3);
    expect([frame[0], frame[1], frame[2], frame[23]]).toEqual([11, 0, 22, 33]);

    // start byte 3 -> channels 24..63; ch 24 + 8 + 1 = 33
    expect(applyChangeOfState(frame, bytes(3, 0, 0b10, 0, 0, 0, 77))).toBe(1);
    expect(frame[33]).toBe(77);

    // Last window: start byte 63 covers 504..543; only channels below 512 are kept.
    expect(applyChangeOfState(frame, bytes(63, 0b10000001, 0, 0, 0, 0b1, 5, 6, 7))).toBe(3);
    expect(frame[504]).toBe(5);
    expect(frame[511]).toBe(6);

    // Malformed: too short, or fewer data bytes than mask bits.
    expect(applyChangeOfState(frame, bytes(0, 1, 0))).toBe(-1);
    expect(applyChangeOfState(frame, bytes(0, 0b11, 0, 0, 0, 0, 1))).toBe(-1);
  });

  it('exposes the documented label numbers', () => {
    expect(ENTTEC_LABEL).toMatchObject({
      getWidgetParameters: 3,
      setWidgetParameters: 4,
      receivedDmx: 5,
      sendDmx: 6,
      sendRdm: 7,
      receiveDmxOnChange: 8,
      changeOfState: 9,
      getSerialNumber: 10,
      sendRdmDiscovery: 11,
    });
  });
});
