import { deflateSync } from 'node:zlib';
import { encodeString as str } from '../src/vista/show-file.js';

// A made-up `.v3s` file holding just what the reader looks for, laid out as it expects.

const u32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
};
const id = (number: number): Buffer => u32(0x1000 + number);
const zeros = (length: number): Buffer => Buffer.alloc(length);

function fixture(number: number): Buffer {
  const name = str('x');
  return Buffer.concat([str('Fixture'), id(number), u32(6), name, name, name, u32(number << 16)]);
}

function position(number: number, x: number, y: number): Buffer {
  const at = zeros(31);
  id(number).copy(at, 0);
  at.writeDoubleBE(x, 15);
  at.writeDoubleBE(y, 23);
  return Buffer.concat([str('FixtureLayoutElement'), at]);
}

function group(name: string, members: number[]): Buffer {
  return Buffer.concat([
    str('StaticGroup'),
    zeros(8),
    str(name),
    u32(members.length),
    ...members.flatMap((n) => [id(n), zeros(1)]),
  ]);
}

/** A value event: the fields sit at fixed offsets from the start of the record. */
function event(number: number, code: string, value: number): Buffer {
  const tag = str('FeatureEvent');
  const record = zeros(60);
  tag.copy(record, 0);
  id(number).copy(record, 28);
  record.writeFloatBE(value, 33);
  Buffer.from(code, 'hex').copy(record, 37);
  return record;
}

/** A cue without a name or a follow, fading over `fadeSec`. */
function cue(fadeSec: number, events: Buffer[]): Buffer {
  const slot = zeros(15);
  slot.writeBigUInt64BE(BigInt(fadeSec * 1e6), 1);
  return Buffer.concat([
    str('Cue'),
    zeros(5),
    u32(0xffffffff),
    zeros(30),
    Buffer.from([0, 0, 0, 6, 1]),
    ...Array.from({ length: 6 }, () => slot),
    Buffer.from([1, 0, 0, 0, 0, 0, 0]),
    ...events,
  ]);
}

/**
 * Fixtures 1, 2 and 3 on the view, a group of 1 and 2, and a cuelist "Sunday" with two cues
 * that set their intensity (and a zoom value, which is not converted).
 */
export function buildVistaShow(): Buffer {
  const body = Buffer.concat([
    fixture(1),
    fixture(2),
    fixture(3),
    position(1, 0, 0),
    position(2, 120, 0),
    position(3, 240, 0),
    group('Front', [1, 2]),
    str('Clip'),
    zeros(8),
    str('Sunday'),
    cue(2, [event(1, '0000', 100), event(2, '0000', 50), event(1, '0099', 1)]),
    cue(3, [event(1, '0000', 0)]),
  ]);
  return Buffer.concat([Buffer.from('VISTA'), deflateSync(body, { level: 1 })]);
}

export const VISTA_PATCH = '1,1:1,Par,Left\n2,1:11,Par,Right\n';
