import { describe, expect, it } from 'vitest';
import {
  MidiParser,
  bytesToHex,
  encodeMsc,
  hexToBytes,
  mscDeviceMatches,
  mscToDispatches,
  parseMsc,
} from '../src/index.js';

describe('parseMsc', () => {
  it('parses GO with cue number and cue list (real bytes)', () => {
    const msg = parseMsc(hexToBytes('F0 7F 00 02 01 01 31 00 31 F7'));
    expect(msg).toMatchObject({
      deviceId: 0,
      commandFormat: 1,
      command: 'GO',
      cue: '1',
      cueList: '1',
    });
  });

  it('parses a decimal cue number sent to all devices', () => {
    expect(parseMsc(hexToBytes('F0 7F 7F 02 01 01 31 2E 35 F7'))).toMatchObject({
      deviceId: 0x7f,
      command: 'GO',
      cue: '1.5',
    });
  });

  it('accepts the payload without F0/F7 framing (as MidiParser yields it)', () => {
    const [sysex] = new MidiParser().push(hexToBytes('F0 7F 05 02 01 02 32 F7'));
    expect(sysex?.type).toBe('sysex');
    if (sysex?.type !== 'sysex') return;
    expect(parseMsc(sysex.data)).toMatchObject({ deviceId: 5, command: 'STOP', cue: '2' });
  });

  it('parses the commands without data', () => {
    expect(parseMsc(hexToBytes('F0 7F 7F 02 01 08 F7'))?.command).toBe('ALL_OFF');
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 03 F7'))?.command).toBe('RESUME');
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 01 F7'))).toMatchObject({ command: 'GO' });
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 01 F7'))?.cue).toBeUndefined();
  });

  it('parses LOAD and GO_OFF with a cue path', () => {
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 05 31 30 00 32 00 33 F7'))).toMatchObject({
      command: 'LOAD',
      cue: '10',
      cueList: '2',
      cuePath: '3',
    });
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 0B 34 F7'))).toMatchObject({
      command: 'GO_OFF',
      cue: '4',
    });
  });

  it('rejects other SysEx, malformed and truncated data', () => {
    expect(parseMsc(hexToBytes('F0 7E 7F 09 01 F7'))).toBeNull(); // GM system on
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 F7'))).toBeNull(); // no command
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 7E F7'))).toBeNull(); // unknown command
    expect(parseMsc(hexToBytes('F0 7F 00 02 01 01 41 F7'))).toBeNull(); // non-digit Q_number
    expect(parseMsc(hexToBytes('F0 7F 00 01 01 01 31 F7'))).toBeNull(); // not MSC (sub-id 1)
  });

  it('round-trips through encodeMsc', () => {
    const bytes = encodeMsc({ deviceId: 3, command: 'GO', cue: '12.5', cueList: '2' });
    expect(bytesToHex(bytes)).toBe('f0 7f 03 02 01 01 31 32 2e 35 00 32 f7');
    expect(parseMsc(bytes)).toMatchObject({
      deviceId: 3,
      command: 'GO',
      cue: '12.5',
      cueList: '2',
    });
    expect(bytesToHex(encodeMsc({ deviceId: 0x7f, command: 'ALL_OFF' }))).toBe(
      'f0 7f 7f 02 01 08 f7',
    );
  });
});

describe('device filtering', () => {
  it('matches all-call, the own id and own groups only', () => {
    expect(mscDeviceMatches(0x7f, { deviceId: 5 })).toBe(true);
    expect(mscDeviceMatches(5, { deviceId: 5 })).toBe(true);
    expect(mscDeviceMatches(6, { deviceId: 5 })).toBe(false);
    expect(mscDeviceMatches(0x71, { deviceId: 5, groups: [1] })).toBe(true);
    expect(mscDeviceMatches(0x72, { deviceId: 5, groups: [1] })).toBe(false);
    expect(mscDeviceMatches(0x70, { deviceId: 5 })).toBe(false);
    expect(mscDeviceMatches(0, {})).toBe(true); // default device id 0
  });
});

describe('mscToDispatches', () => {
  const parse = (hex: string) => {
    const msg = parseMsc(hexToBytes(hex));
    if (!msg) throw new Error('not msc');
    return msg;
  };

  it('GO with cue and list jumps to that cue of that cuelist number', () => {
    expect(mscToDispatches(parse('F0 7F 00 02 01 01 31 2E 35 00 32 F7'))).toEqual([
      { command: 'cuelist.jump', args: { cuelistNumber: 2, cueNumber: '1.5' } },
    ]);
  });

  it('GO without a cue number advances the (default) cuelist', () => {
    expect(mscToDispatches(parse('F0 7F 00 02 01 01 F7'))).toEqual([
      { command: 'cuelist.go', args: { cuelistNumber: 1 } },
    ]);
    expect(mscToDispatches(parse('F0 7F 00 02 01 01 F7'), { defaultCuelistNumber: 4 })).toEqual([
      { command: 'cuelist.go', args: { cuelistNumber: 4 } },
    ]);
    expect(mscToDispatches(parse('F0 7F 00 02 01 01 00 33 F7'))).toEqual([
      { command: 'cuelist.go', args: { cuelistNumber: 3 } },
    ]);
  });

  it('normalizes cue numbers ("01.50" -> "1.5") and drops invalid ones', () => {
    expect(mscToDispatches(parse('F0 7F 00 02 01 01 30 31 2E 35 30 F7'))).toEqual([
      { command: 'cuelist.jump', args: { cuelistNumber: 1, cueNumber: '1.5' } },
    ]);
    expect(mscToDispatches(parse('F0 7F 00 02 01 01 31 2E 32 33 34 F7'))).toEqual([]); // 3 decimals
    expect(mscToDispatches(parse('F0 7F 00 02 01 01 30 F7'))).toEqual([]); // cue 0
  });

  it('GO_OFF releases a cuelist, ALL_OFF releases everything', () => {
    expect(mscToDispatches(parse('F0 7F 00 02 01 0B 31 00 33 F7'))).toEqual([
      { command: 'cuelist.release', args: { cuelistNumber: 3 } },
    ]);
    expect(mscToDispatches(parse('F0 7F 00 02 01 08 F7'))).toEqual([
      { command: 'cuelist.releaseAll', args: {} },
    ]);
  });

  it('STOP, RESUME and LOAD have no Beacon equivalent', () => {
    for (const hex of ['F0 7F 00 02 01 02 F7', 'F0 7F 00 02 01 03 F7', 'F0 7F 00 02 01 05 31 F7']) {
      expect(mscToDispatches(parse(hex))).toEqual([]);
    }
  });

  it('ignores other devices and non-lighting formats', () => {
    expect(mscToDispatches(parse('F0 7F 09 02 01 01 F7'), { deviceId: 1 })).toEqual([]);
    expect(mscToDispatches(parse('F0 7F 01 02 10 01 F7'), { deviceId: 1 })).toEqual([]); // sound
    expect(mscToDispatches(parse('F0 7F 01 02 7F 01 F7'), { deviceId: 1 })).toHaveLength(1); // all types
    expect(mscToDispatches(parse('F0 7F 71 02 01 01 F7'), { groups: [1] })).toHaveLength(1);
  });
});
