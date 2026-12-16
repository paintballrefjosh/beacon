// Reads the few things this converter needs from a Vista (Chroma-Q) `.v3s` show file and its patch
// export. The format is undocumented: everything here was worked out from one show saved by Vista
// 3.4.1762 (archive version 169) and checked against screenshots of it. Expect other versions to
// need changes.
//
// A show file is a short header followed by one zlib stream. Inside it, strings are a big-endian
// u32 byte length followed by UTF-16BE text (length 0xffffffff = no string).
import { inflateSync } from 'node:zlib';

const NULL_STRING = 0xffffffff;
/** The file comes from outside: a small one must not unpack into an enormous one. */
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** Fixtures by Vista's internal 4-byte id (as hex) to the user's fixture number. */
export type FixtureNumbers = ReadonlyMap<string, number>;
export interface Point {
  x: number;
  y: number;
}
export interface VistaGroup {
  name: string;
  members: number[];
}

export function encodeString(text: string): Buffer {
  const body = Buffer.from(text, 'utf16le').swap16();
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

export function readString(data: Buffer, offset: number): { text: string | null; end: number } {
  const length = data.readUInt32BE(offset);
  if (length === NULL_STRING) return { text: null, end: offset + 4 };
  const end = offset + 4 + length;
  if (length % 2 !== 0 || end > data.length) throw new Error(`bad string at byte ${offset}`);
  return {
    text: Buffer.from(data.subarray(offset + 4, end))
      .swap16()
      .toString('utf16le'),
    end,
  };
}

function* occurrences(data: Buffer, needle: Buffer): Generator<number> {
  for (let at = data.indexOf(needle); at >= 0; at = data.indexOf(needle, at + 1)) {
    yield at + needle.length;
  }
}

/** The decompressed body of a `.v3s` file. */
export function unpack(file: Buffer): Buffer {
  const start = Buffer.from([0x78, 0x01]);
  for (let at = file.indexOf(start); at >= 0; at = file.indexOf(start, at + 1)) {
    try {
      return inflateSync(file.subarray(at), { maxOutputLength: MAX_UNPACKED_BYTES });
    } catch {
      // Those two bytes also turn up by chance; try the next place.
    }
  }
  throw new Error('no compressed data found: is this a Vista .v3s show file?');
}

/** Map of Vista's internal 4-byte fixture id (as hex) to the user's fixture number. */
export function readFixtures(data: Buffer): Map<string, number> {
  const fixtures = new Map<string, number>();
  for (const at of occurrences(data, encodeString('Fixture'))) {
    const id = data.toString('hex', at, at + 4);
    if (data.readUInt32BE(at + 4) !== 6) continue; // another record that shares the tag
    let offset = at + 8;
    for (let i = 0; i < 3; i++) offset = readString(data, offset).end;
    const number = data.readUInt32BE(offset) >>> 16;
    if (number !== 0xffff) fixtures.set(id, number); // 65535 is the "Global Values" placeholder
  }
  return fixtures;
}

/** Fixture number to its icon position, in Vista's units (y grows down the screen). */
function readPositions(data: Buffer, fixtures: FixtureNumbers): Map<number, Point> {
  const positions = new Map<number, Point>();
  for (const at of occurrences(data, encodeString('FixtureLayoutElement'))) {
    const number = fixtures.get(data.toString('hex', at, at + 4));
    if (number === undefined) continue;
    if (positions.has(number)) throw new Error(`fixture ${number} is on the layout twice`);
    positions.set(number, { x: data.readDoubleBE(at + 15), y: data.readDoubleBE(at + 23) });
  }
  return positions;
}

/** A member list is a count followed by that many 5-byte entries, each starting with a fixture id. */
function readMembers(data: Buffer, from: number, fixtures: FixtureNumbers): number[] | null {
  for (let at = from; at < from + 400 && at + 4 <= data.length; at++) {
    const count = data.readUInt32BE(at);
    if (count < 1 || count > 200 || at + 4 + count * 5 > data.length) continue;
    const numbers = [];
    for (let i = 0; i < count; i++) {
      const entry = at + 4 + i * 5;
      const number = fixtures.get(data.toString('hex', entry, entry + 4));
      if (number === undefined) break;
      numbers.push(number);
    }
    if (numbers.length === count) return numbers;
  }
  return null;
}

function readStaticGroups(data: Buffer, fixtures: FixtureNumbers): VistaGroup[] {
  const groups: VistaGroup[] = [];
  for (const at of occurrences(data, encodeString('StaticGroup'))) {
    const name = readString(data, at + 8);
    const members = readMembers(data, name.end, fixtures);
    if (!name.text || !members) throw new Error(`could not read the static group at byte ${at}`);
    groups.push({ name: name.text, members });
  }
  return groups;
}

export function readShow(file: Buffer) {
  const data = unpack(file);
  const fixtures = readFixtures(data);
  return {
    data,
    fixtures,
    fixtureNumbers: [...fixtures.values()],
    positions: readPositions(data, fixtures),
    groups: readStaticGroups(data, fixtures),
  };
}
