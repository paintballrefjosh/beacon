import { describe, expect, it } from 'vitest';
import {
  dataCodewords,
  encodeQr,
  formatBits,
  interleave,
  qrByteCapacity,
  qrDataCodewords,
  qrSize,
  qrSvgPath,
  qrVersionFor,
  reedSolomonRemainder,
  versionBits,
} from '../src/lib/qr.js';
import { QR_VECTORS } from './qr-vectors.js';

/** Unpack a vector row (hex, MSB first) into booleans. */
function unpack(row: string, size: number): boolean[] {
  const bits = [...row].map((digit) => parseInt(digit, 16).toString(2).padStart(4, '0')).join('');
  return [...bits.slice(0, size)].map((bit) => bit === '1');
}

describe('QR error correction', () => {
  it('matches the worked example of the spec tutorials (version 1-M, "HELLO WORLD")', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(reedSolomonRemainder(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it('knows the format bits of level M and the version information', () => {
    expect(formatBits(0).toString(2).padStart(15, '0')).toBe('101010000010010');
    expect(formatBits(5).toString(2).padStart(15, '0')).toBe('100000011001110');
    expect(versionBits(7)).toBe(0x07c94);
    expect(versionBits(10)).toBe(0x0a4d3);
  });

  it('builds data codewords: mode, length, bytes, terminator, pad bytes', () => {
    const codewords = dataCodewords(new TextEncoder().encode('Hi'), 1);
    expect(codewords).toHaveLength(16);
    expect(codewords.slice(0, 4)).toEqual([0x40, 0x24, 0x86, 0x90]);
    expect(codewords.slice(4, 8)).toEqual([0xec, 0x11, 0xec, 0x11]);
  });

  it('interleaves blocks and adds error correction up to the total of each version', () => {
    const totals = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
    totals.forEach((total, index) => {
      const version = index + 1;
      const data = new Array<number>(qrDataCodewords(version)).fill(0x55);
      expect(interleave(data, version)).toHaveLength(total);
    });
  });
});

describe('QR capacity', () => {
  it('holds URLs: version for a length, byte capacities of level M', () => {
    expect(qrByteCapacity(1)).toBe(14);
    expect(qrByteCapacity(2)).toBe(26);
    expect(qrByteCapacity(3)).toBe(42);
    expect(qrByteCapacity(10)).toBe(213);
    expect(qrVersionFor(14)).toBe(1);
    expect(qrVersionFor(15)).toBe(2);
    expect(qrVersionFor(213)).toBe(10);
    expect(qrVersionFor(214)).toBeNull();
  });

  it('throws for text that does not fit', () => {
    expect(() => encodeQr('x'.repeat(214))).toThrow(RangeError);
  });
});

describe('QR symbols', () => {
  it.each(QR_VECTORS)('matches the reference encoder for "$text"', (vector) => {
    const symbol = encodeQr(vector.text);
    expect(symbol.version).toBe(vector.version);
    expect(symbol.size).toBe(qrSize(vector.version));
    expect(symbol.mask).toBe(vector.mask);
    expect(symbol.modules.map((row) => row)).toEqual(
      vector.rows.map((row) => unpack(row, symbol.size)),
    );
  });

  it('draws the three finder patterns and the timing lines', () => {
    const { modules, size } = encodeQr('beacon');
    for (const [x, y] of [
      [0, 0],
      [size - 7, 0],
      [0, size - 7],
    ] as const) {
      expect(modules[y]?.[x]).toBe(true);
      expect(modules[y + 3]?.[x + 3]).toBe(true);
      expect(modules[y + 1]?.[x + 1]).toBe(false);
      expect(modules[y + 6]?.[x + 6]).toBe(true);
    }
    for (let i = 8; i < size - 8; i++) expect(modules[6]?.[i]).toBe(i % 2 === 0);
  });

  it('renders an SVG path with a quiet zone', () => {
    const symbol = encodeQr('HELLO');
    const path = qrSvgPath(symbol, 4);
    // The top-left finder pattern starts the first row: 7 dark modules in a run.
    expect(path.startsWith('M4 4h7v1h-7z')).toBe(true);
    const dark = symbol.modules.flat().filter(Boolean).length;
    const painted = [...path.matchAll(/h(\d+)v1/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(painted).toBe(dark);
  });
});
