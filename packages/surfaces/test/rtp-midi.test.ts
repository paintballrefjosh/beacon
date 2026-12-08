import { describe, expect, it } from 'vitest';
import {
  decodeControl,
  decodeRtpMidi,
  encodeRtpMidi,
  encodeSession,
  encodeSync,
} from '../src/rtp-midi.js';

const hex = (text: string) =>
  Uint8Array.from(text.trim().split(/\s+/), (byte) => Number.parseInt(byte, 16));
const list = (messages: readonly Uint8Array[]) => messages.map((m) => [...m]);

describe('AppleMIDI session packets', () => {
  it('decodes an invitation with the peer name', () => {
    const invitation = hex(
      'ff ff 49 4e 00 00 00 02 12 34 56 78 aa bb cc dd 50 72 6f 50 72 65 73 65 6e 74 65 72 00',
    );
    expect(decodeControl(invitation)).toEqual({
      type: 'session',
      command: 'IN',
      version: 2,
      token: 0x12345678,
      ssrc: 0xaabbccdd,
      name: 'ProPresenter',
    });
  });

  it('encodes the answer the way it decodes', () => {
    const ok = encodeSession({
      command: 'OK',
      token: 0x12345678,
      ssrc: 0x01020304,
      name: 'Beacon',
    });
    expect([...ok.subarray(0, 8)]).toEqual([0xff, 0xff, 0x4f, 0x4b, 0, 0, 0, 2]);
    expect(decodeControl(ok)).toMatchObject({ command: 'OK', token: 0x12345678, name: 'Beacon' });
    const bye = encodeSession({ command: 'BY', token: 1, ssrc: 2, name: '' });
    expect(bye).toHaveLength(16);
    expect(decodeControl(bye)).toMatchObject({ command: 'BY', ssrc: 2 });
  });

  it('keeps a session name that is not plain ASCII', () => {
    const name = 'Église – 主 🎹';
    const packet = encodeSession({ command: 'IN', token: 1, ssrc: 2, name });
    expect(decodeControl(packet)).toMatchObject({ name });
  });

  it('round-trips a clock sync', () => {
    const ck = encodeSync({ ssrc: 7, count: 1, timestamps: [10n, 20n, 0n] });
    expect(ck).toHaveLength(36);
    expect(decodeControl(ck)).toEqual({
      type: 'sync',
      ssrc: 7,
      count: 1,
      timestamps: [10n, 20n, 0n],
    });
  });

  it('reads receiver feedback and ignores what is not AppleMIDI', () => {
    expect(decodeControl(hex('ff ff 52 53 00 00 00 09 00 2a 00 00'))).toEqual({
      type: 'feedback',
      ssrc: 9,
      sequence: 42,
    });
    expect(decodeControl(hex('80 61 00 01 00 00 00 00 00 00 00 01'))).toBeNull();
    expect(decodeControl(hex('ff ff 58 58 00 00 00 00'))).toBeNull();
  });
});

describe('RTP-MIDI data packets', () => {
  it('splits the command list, expanding running status after a delta time', () => {
    // Note on C4, then (delta 0, running status) note on D4.
    const packet = hex('80 61 00 05 00 00 00 64 11 22 33 44 06 90 3c 7f 00 3e 7f');
    expect(decodeRtpMidi(packet)).toMatchObject({ ssrc: 0x11223344, sequence: 5 });
    expect(list(decodeRtpMidi(packet)?.messages ?? [])).toEqual([
      [0x90, 0x3c, 0x7f],
      [0x90, 0x3e, 0x7f],
    ]);
  });

  it('reads a delta before the first command (Z) and skips the journal (J)', () => {
    // Z and J set, length 3: a delta of 0x81 0x00, then CC 7 = 100; the journal bytes follow.
    const packet = hex('80 61 00 06 00 00 00 64 00 00 00 01 65 81 00 b0 07 64 01 02 03 04 05');
    expect(list(decodeRtpMidi(packet)?.messages ?? [])).toEqual([[0xb0, 0x07, 0x64]]);
  });

  it('reads a long command section (B), program changes and real-time bytes', () => {
    const body = [0xc0, 0x05, 0x00, 0xf8, 0x00, 0xb1, 0x10, 0x20];
    const packet = Uint8Array.of(
      ...hex('80 61 00 07 00 00 00 00 00 00 00 02'),
      0x80,
      body.length,
      ...body,
    );
    expect(list(decodeRtpMidi(packet)?.messages ?? [])).toEqual([
      [0xc0, 0x05],
      [0xf8],
      [0xb1, 0x10, 0x20],
    ]);
  });

  it('keeps a whole SysEx and drops one split across packets', () => {
    const whole = hex('80 61 00 08 00 00 00 00 00 00 00 03 05 f0 7f 01 02 f7');
    expect(list(decodeRtpMidi(whole)?.messages ?? [])).toEqual([[0xf0, 0x7f, 0x01, 0x02, 0xf7]]);
    const split = hex('80 61 00 09 00 00 00 00 00 00 00 03 04 f0 7f 01 f0');
    expect(decodeRtpMidi(split)?.messages).toEqual([]);
  });

  it('encodes a message that decodes back to itself', () => {
    const message = Uint8Array.of(0x90, 0x40, 0x7f);
    const packet = encodeRtpMidi({ ssrc: 3, sequence: 70000, timestamp: 12, message });
    expect(decodeRtpMidi(packet)).toMatchObject({ ssrc: 3, sequence: 70000 & 0xffff });
    expect(list(decodeRtpMidi(packet)?.messages ?? [])).toEqual([[0x90, 0x40, 0x7f]]);
    const long = Uint8Array.of(0xf0, ...new Array<number>(20).fill(1), 0xf7);
    expect(
      list(
        decodeRtpMidi(encodeRtpMidi({ ssrc: 3, sequence: 1, timestamp: 0, message: long }))
          ?.messages ?? [],
      ),
    ).toEqual([[...long]]);
  });

  it('ignores packets that are not RTP-MIDI', () => {
    expect(decodeRtpMidi(hex('ff ff 49 4e 00 00 00 02 00 00 00 01 00'))).toBeNull();
    expect(decodeRtpMidi(hex('80 60 00 01 00 00 00 00 00 00 00 01 00'))).toBeNull();
  });
});
