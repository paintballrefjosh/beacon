/**
 * A small QR Code encoder (ISO/IEC 18004): byte mode, error correction level M, versions 1 to
 * 10 (up to 213 bytes, plenty for a URL), rendered as a module matrix or an SVG path. No
 * dependencies. The tests compare whole symbols with a reference encoder.
 */

export const QR_MIN_VERSION = 1;
export const QR_MAX_VERSION = 10;

/** Error correction blocks of level M: `[blocks, dataCodewordsPerBlock]` groups, EC per block. */
interface BlockSpec {
  ecPerBlock: number;
  groups: readonly (readonly [blocks: number, dataPerBlock: number])[];
}

const BLOCKS_M: Readonly<Record<number, BlockSpec>> = {
  1: { ecPerBlock: 10, groups: [[1, 16]] },
  2: { ecPerBlock: 16, groups: [[1, 28]] },
  3: { ecPerBlock: 26, groups: [[1, 44]] },
  4: { ecPerBlock: 18, groups: [[2, 32]] },
  5: { ecPerBlock: 24, groups: [[2, 43]] },
  6: { ecPerBlock: 16, groups: [[4, 27]] },
  7: { ecPerBlock: 18, groups: [[4, 31]] },
  8: {
    ecPerBlock: 22,
    groups: [
      [2, 38],
      [2, 39],
    ],
  },
  9: {
    ecPerBlock: 22,
    groups: [
      [3, 36],
      [2, 37],
    ],
  },
  10: {
    ecPerBlock: 26,
    groups: [
      [4, 43],
      [1, 44],
    ],
  },
};

/** Row/column centres of the alignment patterns. */
const ALIGNMENT: Readonly<Record<number, readonly number[]>> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

export const qrSize = (version: number): number => 17 + 4 * version;

function spec(version: number): BlockSpec {
  const found = BLOCKS_M[version];
  if (!found) throw new RangeError(`QR version ${version} is not supported`);
  return found;
}

/** Data codewords of a version at level M. */
export function qrDataCodewords(version: number): number {
  return spec(version).groups.reduce((sum, [blocks, per]) => sum + blocks * per, 0);
}

/** How many bytes a version holds in byte mode at level M. */
export function qrByteCapacity(version: number): number {
  const countBits = version < 10 ? 8 : 16;
  return Math.floor((qrDataCodewords(version) * 8 - 4 - countBits) / 8);
}

// ---- Reed-Solomon over GF(256), primitive polynomial 0x11D -------------------------------

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255] ?? 0;
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : (EXP[(LOG[a] ?? 0) + (LOG[b] ?? 0)] ?? 0);
}

/** The generator polynomial of `degree` (coefficients from the highest power, monic). */
function generator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ (poly[j] ?? 0);
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j] ?? 0, EXP[i] ?? 0);
    }
    poly = next;
  }
  return poly;
}

/** The `degree` error correction codewords of a data block. */
export function reedSolomonRemainder(data: readonly number[], degree: number): number[] {
  const gen = generator(degree);
  const rest = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ (rest.shift() ?? 0);
    rest.push(0);
    for (let i = 0; i < degree; i++) rest[i] = (rest[i] ?? 0) ^ gfMul(gen[i + 1] ?? 0, factor);
  }
  return rest;
}

// ---- Codewords ---------------------------------------------------------------------------

/** The smallest version (1 to 10) that holds `byteLength` bytes, or `null`. */
export function qrVersionFor(byteLength: number): number | null {
  for (let version = QR_MIN_VERSION; version <= QR_MAX_VERSION; version++) {
    if (byteLength <= qrByteCapacity(version)) return version;
  }
  return null;
}

/** Mode indicator, length, the bytes, terminator and padding: the data codewords of a version. */
export function dataCodewords(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  const capacityBits = qrDataCodewords(version) * 8;
  push(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | (bits[i + j] ?? 0);
    codewords.push(byte);
  }
  for (let pad = 0xec; codewords.length < qrDataCodewords(version); pad ^= 0xec ^ 0x11) {
    codewords.push(pad);
  }
  return codewords;
}

/** Split into blocks, add each block's error correction, interleave. */
export function interleave(data: readonly number[], version: number): number[] {
  const { ecPerBlock, groups } = spec(version);
  const dataBlocks: number[][] = [];
  let at = 0;
  for (const [blocks, per] of groups) {
    for (let i = 0; i < blocks; i++) {
      dataBlocks.push(data.slice(at, at + per));
      at += per;
    }
  }
  const ecBlocks = dataBlocks.map((block) => reedSolomonRemainder(block, ecPerBlock));
  const out: number[] = [];
  const longest = Math.max(...dataBlocks.map((block) => block.length));
  for (let i = 0; i < longest; i++) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i] ?? 0);
  }
  for (let i = 0; i < ecPerBlock; i++) for (const block of ecBlocks) out.push(block[i] ?? 0);
  return out;
}

// ---- Format and version information ------------------------------------------------------

/** The 15 format bits of level M and a mask (BCH(15,5), XOR 0x5412). */
export function formatBits(mask: number): number {
  const data = (0b00 << 3) | mask; // level M is 00
  let rest = data;
  for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
  return ((data << 10) | rest) ^ 0x5412;
}

/** The 18 version bits (BCH(18,6)) of versions 7 and up. */
export function versionBits(version: number): number {
  let rest = version;
  for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
  return (version << 12) | rest;
}

// ---- The matrix --------------------------------------------------------------------------

export interface QrMatrix {
  version: number;
  /** Modules per side. */
  size: number;
  /** The mask pattern (0 to 7) that was used. */
  mask: number;
  /** `modules[row][column]`: true is a dark module. */
  modules: boolean[][];
}

const bit = (value: number, index: number): boolean => ((value >>> index) & 1) === 1;

class Grid {
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];
  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }
  set(x: number, y: number, dark: boolean): void {
    const row = this.modules[y];
    const flags = this.isFunction[y];
    if (!row || !flags || x < 0 || x >= this.size) return;
    row[x] = dark;
    flags[x] = true;
  }
}

function drawFunctionPatterns(grid: Grid, version: number): void {
  const { size } = grid;
  for (let i = 0; i < size; i++) {
    grid.set(6, i, i % 2 === 0);
    grid.set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        grid.set(cx + dx, cy + dy, distance !== 2 && distance !== 4);
      }
    }
  }
  const centres = ALIGNMENT[version] ?? [];
  const last = centres.length - 1;
  centres.forEach((cy, row) => {
    centres.forEach((cx, column) => {
      if (
        (row === 0 && column === 0) ||
        (row === 0 && column === last) ||
        (row === last && column === 0)
      ) {
        return;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          grid.set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    });
  });
  drawFormat(grid, 0);
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      grid.set(a, b, bit(bits, i));
      grid.set(b, a, bit(bits, i));
    }
  }
}

/** Draw both copies of the format bits and the always-dark module. */
function drawFormat(grid: Grid, mask: number): void {
  const { size } = grid;
  const bits = formatBits(mask);
  for (let i = 0; i <= 5; i++) grid.set(8, i, bit(bits, i));
  grid.set(8, 7, bit(bits, 6));
  grid.set(8, 8, bit(bits, 7));
  grid.set(7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i++) grid.set(14 - i, 8, bit(bits, i));
  for (let i = 0; i < 8; i++) grid.set(size - 1 - i, 8, bit(bits, i));
  for (let i = 8; i < 15; i++) grid.set(8, size - 15 + i, bit(bits, i));
  grid.set(8, size - 8, true);
}

function placeCodewords(grid: Grid, codewords: readonly number[]): void {
  const { size } = grid;
  let index = 0;
  const total = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (grid.isFunction[y]?.[x] || index >= total) continue;
        const row = grid.modules[y];
        if (row) row[x] = bit(codewords[index >>> 3] ?? 0, 7 - (index & 7));
        index++;
      }
    }
  }
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(grid: Grid, mask: number): void {
  const test = MASKS[mask];
  if (!test) throw new RangeError(`QR mask ${mask} does not exist`);
  for (let y = 0; y < grid.size; y++) {
    const row = grid.modules[y];
    for (let x = 0; x < grid.size; x++) {
      if (row && !grid.isFunction[y]?.[x] && test(x, y)) row[x] = !row[x];
    }
  }
}

/** Runs of five or more, 2x2 blocks, finder-like patterns and dark/light balance (§7.8.3). */
export function penalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  const at = (x: number, y: number): boolean => modules[y]?.[x] ?? false;
  let score = 0;

  const lines = (get: (i: number, j: number) => boolean): void => {
    for (let i = 0; i < size; i++) {
      let run = 1;
      for (let j = 1; j <= size; j++) {
        if (j < size && get(i, j) === get(i, j - 1)) run++;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      // 1:1:3:1:1 finder-like patterns with four light modules on one side.
      for (let j = 0; j + 7 <= size; j++) {
        const core =
          get(i, j) &&
          !get(i, j + 1) &&
          get(i, j + 2) &&
          get(i, j + 3) &&
          get(i, j + 4) &&
          !get(i, j + 5) &&
          get(i, j + 6);
        if (!core) continue;
        const lightBefore = j >= 4 && [1, 2, 3, 4].every((k) => !get(i, j - k));
        const lightAfter = j + 11 <= size && [7, 8, 9, 10].every((k) => !get(i, j + k));
        if (lightBefore) score += 40;
        if (lightAfter) score += 40;
      }
    }
  };
  lines((row, column) => at(column, row));
  lines((column, row) => at(column, row));

  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const colour = at(x, y);
      if (colour === at(x + 1, y) && colour === at(x, y + 1) && colour === at(x + 1, y + 1)) {
        score += 3;
      }
    }
  }

  let dark = 0;
  for (const row of modules) for (const module of row) if (module) dark++;
  const percent = (dark * 100) / (size * size);
  score += Math.abs(Math.ceil(percent / 5) - 10) * 10;
  return score;
}

export interface EncodeOptions {
  /** Force a mask pattern (0 to 7) instead of picking the best one (for tests). */
  mask?: number;
  /** Force a version (for tests). Default: the smallest that fits. */
  version?: number;
}

/**
 * Encode `text` (UTF-8) as a QR Code, byte mode, error correction M. Throws a `RangeError` when
 * it does not fit version 10 (213 bytes).
 */
export function encodeQr(text: string, options: EncodeOptions = {}): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = options.version ?? qrVersionFor(bytes.length);
  if (version === null || bytes.length > qrByteCapacity(version)) {
    throw new RangeError(`"${text.slice(0, 20)}..." is too long for a QR code (max 213 bytes)`);
  }
  const codewords = interleave(dataCodewords(bytes, version), version);
  const size = qrSize(version);

  let best: { grid: Grid; mask: number; score: number } | null = null;
  const candidates = options.mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [options.mask];
  for (const mask of candidates) {
    const grid = new Grid(size);
    drawFunctionPatterns(grid, version);
    placeCodewords(grid, codewords);
    applyMask(grid, mask);
    drawFormat(grid, mask);
    const score = penalty(grid.modules);
    if (!best || score < best.score) best = { grid, mask, score };
  }
  if (!best) throw new RangeError('no QR mask to try');
  return { version, size, mask: best.mask, modules: best.grid.modules };
}

/** One SVG path (`M x y h1 v1 h-1 z` per dark module), with `quiet` light modules around it. */
export function qrSvgPath(matrix: QrMatrix, quiet = 4): string {
  const parts: string[] = [];
  matrix.modules.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x++;
        continue;
      }
      let end = x;
      while (row[end]) end++;
      parts.push(`M${x + quiet} ${y + quiet}h${end - x}v1h-${end - x}z`);
      x = end;
    }
  });
  return parts.join('');
}

/** Side length of the rendered symbol including its quiet zone. */
export const qrViewSize = (matrix: QrMatrix, quiet = 4): number => matrix.size + quiet * 2;
