import { describe, expect, it } from 'vitest';
import {
  OSC_IMMEDIATELY,
  OscError,
  bytesToHex,
  decodeOsc,
  encodeOsc,
  flattenOsc,
  hexToBytes,
  isOscBundle,
  oscArgValue,
  oscBlob,
  oscFloat,
  oscInt,
  oscPatternMatches,
  oscString,
  oscToInputEvent,
} from '../src/index.js';
import type { OscPacket } from '../src/index.js';

describe('OSC codec (spec examples)', () => {
  it('encodes /oscillator/4/frequency 440.0 exactly as in the OSC 1.0 spec', () => {
    const bytes = encodeOsc({ address: '/oscillator/4/frequency', args: [oscFloat(440)] });
    expect(bytesToHex(bytes)).toBe(
      '2f 6f 73 63 69 6c 6c 61 74 6f 72 2f 34 2f 66 72 65 71 75 65 6e 63 79 00 ' +
        '2c 66 00 00 43 dc 00 00',
    );
    expect(decodeOsc(bytes)).toEqual({
      address: '/oscillator/4/frequency',
      args: [{ type: 'f', value: 440 }],
    });
  });

  it('encodes /foo ,iisff exactly as in the OSC 1.0 spec', () => {
    const bytes = encodeOsc({
      address: '/foo',
      args: [oscInt(1000), oscInt(-1), oscString('hello'), oscFloat(1.234), oscFloat(5.678)],
    });
    expect(bytesToHex(bytes)).toBe(
      '2f 66 6f 6f 00 00 00 00 2c 69 69 73 66 66 00 00 ' +
        '00 00 03 e8 ff ff ff ff 68 65 6c 6c 6f 00 00 00 3f 9d f3 b6 40 b5 b2 2d',
    );
    const decoded = decodeOsc(bytes);
    expect(isOscBundle(decoded)).toBe(false);
    if (isOscBundle(decoded)) return;
    expect(decoded.args.map(oscArgValue)).toEqual([
      1000,
      -1,
      'hello',
      Math.fround(1.234),
      Math.fround(5.678),
    ]);
  });

  it('pads strings to 4 bytes including the terminator', () => {
    for (const [text, size] of [
      ['', 4],
      ['a', 4],
      ['abc', 4],
      ['abcd', 8],
      ['abcde', 8],
    ] as const) {
      const bytes = encodeOsc({ address: '/x', args: [oscString(text)] });
      // "/x\0\0" + ",s\0\0" + string
      expect(bytes.length).toBe(8 + size);
      expect(bytes.length % 4).toBe(0);
    }
  });

  it('round-trips all argument types', () => {
    const message: OscPacket = {
      address: '/all/types',
      args: [
        oscInt(-123456),
        oscFloat(0.5),
        oscString('héllo wörld ✓'),
        oscBlob(Uint8Array.of(1, 2, 3, 4, 5)),
        { type: 'h', value: -9007199254740993n },
        { type: 'd', value: Math.PI },
        { type: 't', value: 0xdeadbeefcafen },
        { type: 'T' },
        { type: 'F' },
        { type: 'N' },
        { type: 'I' },
      ],
    };
    const bytes = encodeOsc(message);
    expect(bytes.length % 4).toBe(0);
    expect(decodeOsc(bytes)).toEqual(message);
  });

  it('round-trips an empty blob and an argument-less message', () => {
    const m: OscPacket = { address: '/go', args: [] };
    expect(decodeOsc(encodeOsc(m))).toEqual(m);
    const b: OscPacket = { address: '/b', args: [oscBlob(new Uint8Array())] };
    expect(decodeOsc(encodeOsc(b))).toEqual(b);
  });

  it('decodes a message with no type tag string (very old senders)', () => {
    expect(decodeOsc(hexToBytes('2f 67 6f 00'))).toEqual({ address: '/go', args: [] });
  });
});

describe('OSC bundles', () => {
  it('encodes and decodes nested bundles', () => {
    const packet: OscPacket = {
      timetag: OSC_IMMEDIATELY,
      elements: [
        { address: '/a', args: [oscInt(1)] },
        {
          timetag: 0x0000000100000000n,
          elements: [
            { address: '/b', args: [oscFloat(0.25)] },
            { timetag: OSC_IMMEDIATELY, elements: [{ address: '/c', args: [] }] },
          ],
        },
        { address: '/d', args: [oscString('x')] },
      ],
    };
    const bytes = encodeOsc(packet);
    expect(bytesToHex(bytes.subarray(0, 16))).toBe(
      '23 62 75 6e 64 6c 65 00 00 00 00 00 00 00 00 01',
    );
    expect(decodeOsc(bytes)).toEqual(packet);
    expect(flattenOsc(decodeOsc(bytes)).map((m) => m.address)).toEqual(['/a', '/b', '/c', '/d']);
  });

  it('flattens a plain message to itself', () => {
    expect(flattenOsc({ address: '/x', args: [] })).toEqual([{ address: '/x', args: [] }]);
  });

  it('rejects malformed packets', () => {
    expect(() => decodeOsc(new Uint8Array())).toThrow(OscError);
    expect(() => decodeOsc(hexToBytes('2f 67 6f 6f'))).toThrow(OscError); // unterminated
    expect(() => decodeOsc(hexToBytes('67 6f 00 00'))).toThrow(OscError); // no leading slash
    expect(() => decodeOsc(hexToBytes('2f 67 00 00 2c 69 00 00 00 00'))).toThrow(OscError); // short int
    expect(() => decodeOsc(hexToBytes('2f 67 00 00 2c 78 00 00'))).toThrow(OscError); // bad tag
    expect(() => decodeOsc(hexToBytes('2f 67 00 00 2c 62 00 00 00 00 00 40'))).toThrow(OscError); // blob overrun
    // bundle element claiming more bytes than exist
    expect(() =>
      decodeOsc(
        hexToBytes('23 62 75 6e 64 6c 65 00 00 00 00 00 00 00 00 01 00 00 01 00 2f 61 00 00'),
      ),
    ).toThrow(OscError);
    expect(() => encodeOsc({ address: 'nope', args: [] })).toThrow(OscError);
  });

  it('refuses absurdly deep nesting', () => {
    let packet: OscPacket = { address: '/x', args: [] };
    for (let i = 0; i < 40; i++) packet = { timetag: OSC_IMMEDIATELY, elements: [packet] };
    expect(() => decodeOsc(encodeOsc(packet))).toThrow(OscError);
  });
});

describe('oscPatternMatches', () => {
  const yes = (pattern: string, address: string) =>
    expect(oscPatternMatches(pattern, address), `${pattern} ~ ${address}`).toBe(true);
  const no = (pattern: string, address: string) =>
    expect(oscPatternMatches(pattern, address), `${pattern} !~ ${address}`).toBe(false);

  it('matches literals', () => {
    yes('/a/b', '/a/b');
    no('/a/b', '/a/c');
    no('/a/b', '/a/b/c');
  });

  it('* matches any run of characters within one part', () => {
    yes('/a/*', '/a/anything');
    yes('/a/b*', '/a/b');
    yes('/a/*c', '/a/abc');
    yes('/*/fader1', '/1/fader1');
    no('/a/*', '/a/b/c'); // never crosses a slash
    no('/a/*c', '/a/abd');
  });

  it('? matches exactly one character', () => {
    yes('/fader?', '/fader1');
    no('/fader?', '/fader12');
    no('/fader?', '/fader');
  });

  it('[a-z] sets, ranges and negation', () => {
    yes('/fader[0-9]', '/fader7');
    no('/fader[0-9]', '/faderx');
    yes('/f[abc]', '/fb');
    no('/f[abc]', '/fd');
    yes('/f[!abc]', '/fd');
    no('/f[!abc]', '/fa');
    yes('/f[a-c1-3]', '/f2');
  });

  it('{foo,bar} alternatives', () => {
    yes('/cue/{go,stop}', '/cue/go');
    yes('/cue/{go,stop}', '/cue/stop');
    no('/cue/{go,stop}', '/cue/back');
    yes('/{a,b}/{1,2}', '/b/2');
    yes('/x{go,stop}y', '/xstopy');
  });

  it('combines wildcards and treats bad patterns as no match', () => {
    yes('/1/*/fader[0-9]?', '/1/page/fader33');
    yes('/a[', '/a['); // identical strings still match literally
    no('/a[b', '/ab');
    no('/a{b', '/ab');
  });

  it('escapes regular-expression characters in literals', () => {
    yes('/a.b', '/a.b');
    no('/a.b*', '/axb');
    yes('/a+b/*', '/a+b/c');
    no('/a(b)', '/ab');
  });
});

describe('oscToInputEvent', () => {
  it('uses the first numeric argument, clamped to 0..1', () => {
    expect(oscToInputEvent('s', '/1/fader1', [oscFloat(0.25)])).toMatchObject({
      kind: 'osc',
      address: '/1/fader1',
      value: 0.25,
      raw: 0.25,
    });
    expect(oscToInputEvent('s', '/x', [oscFloat(7)]).value).toBe(1);
    expect(oscToInputEvent('s', '/x', [oscFloat(-1)]).value).toBe(0);
    expect(oscToInputEvent('s', '/x', [oscString('hi'), oscInt(1)]).value).toBe(1);
  });

  it('booleans are 1/0 and an argument-less message is a momentary press', () => {
    expect(oscToInputEvent('s', '/x', [{ type: 'T' }]).value).toBe(1);
    expect(oscToInputEvent('s', '/x', [{ type: 'F' }]).value).toBe(0);
    expect(oscToInputEvent('s', '/x', [])).toMatchObject({ value: 1, momentary: true });
    expect(oscToInputEvent('s', '/x', [oscFloat(1)]).momentary).toBeUndefined();
  });
});
