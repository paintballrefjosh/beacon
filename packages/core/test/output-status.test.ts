import { describe, expect, it } from 'vitest';
import {
  flattenOutputStatus,
  outputStatKey,
  readOutputStatus,
} from '../src/schemas/output-status.js';
import type { OutputStatus } from '../src/schemas/output-status.js';

const artnet: OutputStatus = {
  kind: 'artnet',
  count: 1,
  state: 'sending',
  fps: 44,
  pps: 88,
  error: null,
};
const usb: OutputStatus = {
  kind: 'usb',
  count: 2,
  state: 'error',
  fps: null,
  pps: null,
  error: 'Not connected',
};

describe('output status in engine.stats', () => {
  it('names the keys output<Kind><Field>', () => {
    expect(outputStatKey('artnet', 'state')).toBe('outputArtnetState');
    expect(outputStatKey('usb', 'fps')).toBe('outputUsbFps');
    expect(outputStatKey('sacn', 'count')).toBe('outputSacnCount');
  });

  it('flattens to plain scalars and reads back unchanged, in display order', () => {
    const flat = flattenOutputStatus([artnet, usb]);
    for (const value of Object.values(flat)) {
      expect(['number', 'string'].includes(typeof value) || value === null).toBe(true);
    }
    expect(readOutputStatus(flat)).toEqual([usb, artnet]);
  });

  it('reads nothing from stats that carry no output status (older server, fake engine)', () => {
    expect(readOutputStatus(undefined)).toEqual([]);
    expect(readOutputStatus({ running: true, frameRateHz: 44 })).toEqual([]);
    expect(readOutputStatus({ outputSacnCount: 0, outputSacnState: 'sending' })).toEqual([]);
  });

  it('treats an unknown state as idle', () => {
    expect(readOutputStatus({ outputSacnCount: 1, outputSacnState: 'on fire' })[0]).toMatchObject({
      kind: 'sacn',
      state: 'idle',
      fps: null,
      error: null,
    });
  });
});
