import { describe, expect, it } from 'vitest';
import {
  MidiParser,
  bytesToHex,
  encodeMidi,
  hexToBytes,
  midiToInputEvent,
  parseMidi,
} from '../src/index.js';
import type { MidiMessage } from '../src/index.js';

describe('MIDI codec', () => {
  const samples: MidiMessage[] = [
    { type: 'noteOn', channel: 1, note: 60, velocity: 100 },
    { type: 'noteOff', channel: 16, note: 0, velocity: 64 },
    { type: 'polyPressure', channel: 3, note: 61, pressure: 12 },
    { type: 'cc', channel: 2, controller: 7, value: 127 },
    { type: 'programChange', channel: 10, program: 99 },
    { type: 'channelPressure', channel: 5, pressure: 1 },
    { type: 'pitchBend', channel: 4, value: 0 },
    { type: 'pitchBend', channel: 4, value: 8192 },
    { type: 'pitchBend', channel: 4, value: 16383 },
    { type: 'pitchBend', channel: 4, value: 1234 },
    { type: 'sysex', data: Uint8Array.of(0x7f, 0x00, 0x02, 0x01, 0x01) },
    { type: 'timeCode', value: 0x35 },
    { type: 'songPosition', value: 9000 },
    { type: 'songSelect', song: 3 },
    { type: 'tuneRequest' },
    { type: 'clock' },
    { type: 'start' },
    { type: 'continue' },
    { type: 'stop' },
    { type: 'activeSensing' },
    { type: 'reset' },
  ];

  it('round-trips every message type', () => {
    for (const message of samples) {
      expect(parseMidi(encodeMidi(message)), JSON.stringify(message)).toEqual([message]);
    }
  });

  it('encodes known byte strings', () => {
    expect(bytesToHex(encodeMidi({ type: 'noteOn', channel: 1, note: 60, velocity: 127 }))).toBe(
      '90 3c 7f',
    );
    expect(bytesToHex(encodeMidi({ type: 'cc', channel: 16, controller: 1, value: 2 }))).toBe(
      'bf 01 02',
    );
    // 14-bit: LSB first
    expect(bytesToHex(encodeMidi({ type: 'pitchBend', channel: 1, value: 8192 }))).toBe('e0 00 40');
    expect(bytesToHex(encodeMidi({ type: 'programChange', channel: 2, program: 5 }))).toBe('c1 05');
    expect(bytesToHex(encodeMidi({ type: 'sysex', data: Uint8Array.of(1, 2) }))).toBe(
      'f0 01 02 f7',
    );
  });

  it('treats note-on with velocity 0 as note-off', () => {
    expect(parseMidi([0x90, 60, 0])).toEqual([
      { type: 'noteOff', channel: 1, note: 60, velocity: 0 },
    ]);
  });

  it('decodes pitch bend as a 14-bit value', () => {
    expect(parseMidi([0xe2, 0x7f, 0x7f])).toEqual([
      { type: 'pitchBend', channel: 3, value: 16383 },
    ]);
    expect(parseMidi([0xe2, 0x01, 0x01])).toEqual([{ type: 'pitchBend', channel: 3, value: 129 }]);
  });

  it('supports running status', () => {
    expect(parseMidi([0x90, 60, 100, 62, 90, 64, 0, 0xb0, 7, 10, 8, 20])).toEqual([
      { type: 'noteOn', channel: 1, note: 60, velocity: 100 },
      { type: 'noteOn', channel: 1, note: 62, velocity: 90 },
      { type: 'noteOff', channel: 1, note: 64, velocity: 0 },
      { type: 'cc', channel: 1, controller: 7, value: 10 },
      { type: 'cc', channel: 1, controller: 8, value: 20 },
    ]);
  });

  it('keeps running status across chunks and messages split mid-way', () => {
    const parser = new MidiParser();
    expect(parser.push([0x90, 60])).toEqual([]);
    expect(parser.push([100, 62])).toEqual([
      { type: 'noteOn', channel: 1, note: 60, velocity: 100 },
    ]);
    expect(parser.push([90])).toEqual([{ type: 'noteOn', channel: 1, note: 62, velocity: 90 }]);
  });

  it('lets real-time bytes interleave without breaking a message or running status', () => {
    expect(parseMidi([0x90, 60, 0xf8, 100, 0xf8, 62, 0xfa, 90])).toEqual([
      { type: 'clock' },
      { type: 'noteOn', channel: 1, note: 60, velocity: 100 },
      { type: 'clock' },
      { type: 'start' },
      { type: 'noteOn', channel: 1, note: 62, velocity: 90 },
    ]);
  });

  it('cancels running status after a system common message', () => {
    expect(parseMidi([0x90, 60, 100, 0xf6, 62, 90])).toEqual([
      { type: 'noteOn', channel: 1, note: 60, velocity: 100 },
      { type: 'tuneRequest' },
    ]);
  });

  it('frames SysEx, also across chunks and with real-time inside', () => {
    const parser = new MidiParser();
    expect(parser.push([0xf0, 0x7f, 0x00])).toEqual([]);
    expect(parser.push([0xf8, 0x02, 0xf7])).toEqual([
      { type: 'clock' },
      { type: 'sysex', data: Uint8Array.of(0x7f, 0x00, 0x02) },
    ]);
    // a note after the sysex needs its own status byte
    expect(parser.push([60, 100])).toEqual([]);
  });

  it('aborts an unfinished SysEx when a status byte arrives', () => {
    expect(parseMidi([0xf0, 1, 2, 3, 0x90, 60, 100])).toEqual([
      { type: 'noteOn', channel: 1, note: 60, velocity: 100 },
    ]);
  });

  it('drops stray data bytes and clamps values it encodes', () => {
    expect(parseMidi([60, 100, 0x90, 1, 2])).toEqual([
      { type: 'noteOn', channel: 1, note: 1, velocity: 2 },
    ]);
    expect(bytesToHex(encodeMidi({ type: 'cc', channel: 1, controller: 200, value: -5 }))).toBe(
      'b0 7f 00',
    );
  });

  it('hex helpers round-trip', () => {
    expect(bytesToHex(hexToBytes('90 3c 7f'))).toBe('90 3c 7f');
    expect(() => hexToBytes('9')).toThrow();
  });
});

describe('midiToInputEvent', () => {
  it('normalizes notes, CCs, pitch bend and program changes', () => {
    expect(midiToInputEvent('s', { type: 'noteOn', channel: 2, note: 5, velocity: 127 })).toEqual({
      surfaceId: 's',
      kind: 'midi-note',
      channel: 2,
      number: 5,
      value: 1,
      raw: 127,
    });
    expect(
      midiToInputEvent('s', { type: 'noteOff', channel: 2, note: 5, velocity: 40 })?.value,
    ).toBe(0);
    expect(
      midiToInputEvent('s', { type: 'cc', channel: 1, controller: 48, value: 127 }),
    ).toMatchObject({ kind: 'midi-cc', number: 48, value: 1, raw: 127 });
    expect(midiToInputEvent('s', { type: 'pitchBend', channel: 9, value: 16383 })).toMatchObject({
      kind: 'midi-pitchbend',
      channel: 9,
      value: 1,
      raw: 16383,
    });
    expect(midiToInputEvent('s', { type: 'programChange', channel: 1, program: 7 })).toMatchObject({
      kind: 'midi-program',
      number: 7,
      momentary: true,
    });
    expect(midiToInputEvent('s', { type: 'clock' })).toBeNull();
    expect(midiToInputEvent('s', { type: 'sysex', data: new Uint8Array() })).toBeNull();
  });
});
