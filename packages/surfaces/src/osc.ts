/**
 * OSC 1.0 codec: messages, (nested) bundles and address-pattern matching. Pure; big-endian;
 * every field padded to 4 bytes.
 *
 * Supported type tags: `i` int32, `f` float32, `s` string, `b` blob, `h` int64, `d` float64,
 * `t` time tag, and the argument-less `T` true, `F` false, `N` nil, `I` infinitum. A packet
 * without a type tag string (very old senders) decodes as a message with no arguments.
 */

export type OscArg =
  | { type: 'i'; value: number }
  | { type: 'f'; value: number }
  | { type: 's'; value: string }
  | { type: 'b'; value: Uint8Array }
  | { type: 'h'; value: bigint }
  | { type: 'd'; value: number }
  | { type: 't'; value: bigint }
  | { type: 'T' }
  | { type: 'F' }
  | { type: 'N' }
  | { type: 'I' };

export interface OscMessage {
  address: string;
  args: OscArg[];
}

export interface OscBundle {
  /** 64-bit NTP time tag; 1n means "immediately". */
  timetag: bigint;
  elements: OscPacket[];
}

export type OscPacket = OscMessage | OscBundle;

export const OSC_IMMEDIATELY = 1n;

export class OscError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OscError';
  }
}

export function isOscBundle(packet: OscPacket): packet is OscBundle {
  return 'elements' in packet;
}

// ---- argument helpers -------------------------------------------------------------------

export const oscInt = (value: number): OscArg => ({ type: 'i', value });
export const oscFloat = (value: number): OscArg => ({ type: 'f', value });
export const oscString = (value: string): OscArg => ({ type: 's', value });
export const oscBlob = (value: Uint8Array): OscArg => ({ type: 'b', value });
export const oscBool = (value: boolean): OscArg => ({ type: value ? 'T' : 'F' });

/** The JavaScript value of an argument (`T`/`F` booleans, `N` null, `I` Infinity). */
export function oscArgValue(arg: OscArg): number | string | boolean | bigint | Uint8Array | null {
  switch (arg.type) {
    case 'T':
      return true;
    case 'F':
      return false;
    case 'N':
      return null;
    case 'I':
      return Number.POSITIVE_INFINITY;
    default:
      return arg.value;
  }
}

// ---- UTF-8 (no TextEncoder in the portable lib set) -------------------------------------

function utf8Encode(text: string): number[] {
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return out;
}

function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i] as number;
    let code = 0xfffd;
    let len = 1;
    if (b < 0x80) code = b;
    else if (b >= 0xc2 && b < 0xe0) {
      code = ((b & 0x1f) << 6) | ((bytes[i + 1] ?? 0) & 0x3f);
      len = 2;
    } else if (b >= 0xe0 && b < 0xf0) {
      code =
        ((b & 0x0f) << 12) | (((bytes[i + 1] ?? 0) & 0x3f) << 6) | ((bytes[i + 2] ?? 0) & 0x3f);
      len = 3;
    } else if (b >= 0xf0 && b < 0xf5) {
      code =
        ((b & 0x07) << 18) |
        (((bytes[i + 1] ?? 0) & 0x3f) << 12) |
        (((bytes[i + 2] ?? 0) & 0x3f) << 6) |
        ((bytes[i + 3] ?? 0) & 0x3f);
      len = 4;
    }
    out += code > 0x10ffff ? '�' : String.fromCodePoint(code);
    i += len;
  }
  return out;
}

// ---- encode -----------------------------------------------------------------------------

const pad4 = (n: number): number => (4 - (n % 4)) % 4;

class Writer {
  private chunks: Uint8Array[] = [];
  length = 0;

  bytes(data: ArrayLike<number>): void {
    const chunk = Uint8Array.from(data);
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  zeros(count: number): void {
    if (count > 0) this.bytes(new Uint8Array(count));
  }

  /** Null-terminated string padded to a multiple of 4 bytes. */
  string(text: string): void {
    const data = utf8Encode(text);
    this.bytes(data);
    this.zeros(1 + pad4(data.length + 1));
  }

  view(size: number, write: (view: DataView) => void): void {
    const buffer = new Uint8Array(size);
    write(new DataView(buffer.buffer));
    this.bytes(buffer);
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

function writeMessage(w: Writer, message: OscMessage): void {
  if (!message.address.startsWith('/')) throw new OscError('OSC address must start with "/"');
  w.string(message.address);
  w.string(',' + message.args.map((a) => a.type).join(''));
  for (const arg of message.args) {
    switch (arg.type) {
      case 'i':
        w.view(4, (v) => v.setInt32(0, arg.value));
        break;
      case 'f':
        w.view(4, (v) => v.setFloat32(0, arg.value));
        break;
      case 's':
        w.string(arg.value);
        break;
      case 'b':
        w.view(4, (v) => v.setInt32(0, arg.value.length));
        w.bytes(arg.value);
        w.zeros(pad4(arg.value.length));
        break;
      case 'h':
        w.view(8, (v) => v.setBigInt64(0, arg.value));
        break;
      case 't':
        w.view(8, (v) => v.setBigUint64(0, arg.value));
        break;
      case 'd':
        w.view(8, (v) => v.setFloat64(0, arg.value));
        break;
      default:
        break; // T F N I carry no data
    }
  }
}

function writePacket(w: Writer, packet: OscPacket): void {
  if (!isOscBundle(packet)) {
    writeMessage(w, packet);
    return;
  }
  w.string('#bundle');
  w.view(8, (v) => v.setBigUint64(0, packet.timetag));
  for (const element of packet.elements) {
    const inner = new Writer();
    writePacket(inner, element);
    w.view(4, (v) => v.setInt32(0, inner.length));
    w.bytes(inner.finish());
  }
}

/** Encode a message or bundle to a datagram. */
export function encodeOsc(packet: OscPacket): Uint8Array {
  const w = new Writer();
  writePacket(w, packet);
  return w.finish();
}

// ---- decode -----------------------------------------------------------------------------

const MAX_BUNDLE_DEPTH = 16;

class Reader {
  offset = 0;
  readonly data: Uint8Array;
  readonly view: DataView;

  constructor(data: Uint8Array, view: DataView) {
    this.data = data;
    this.view = view;
  }

  need(count: number): void {
    if (count < 0 || this.offset + count > this.data.length) {
      throw new OscError('truncated OSC packet');
    }
  }

  string(): string {
    let end = this.offset;
    while (end < this.data.length && this.data[end] !== 0) end++;
    if (end >= this.data.length) throw new OscError('unterminated OSC string');
    const text = utf8Decode(this.data.subarray(this.offset, end));
    const size = end - this.offset + 1;
    this.need(size + pad4(size));
    this.offset += size + pad4(size);
    return text;
  }

  int32(): number {
    this.need(4);
    const v = this.view.getInt32(this.offset);
    this.offset += 4;
    return v;
  }

  atEnd(): boolean {
    return this.offset >= this.data.length;
  }
}

function readMessage(r: Reader): OscMessage {
  const address = r.string();
  if (!address.startsWith('/')) throw new OscError('OSC address must start with "/"');
  if (r.atEnd()) return { address, args: [] };
  const tags = r.string();
  if (!tags.startsWith(',')) throw new OscError('missing OSC type tag string');
  const args: OscArg[] = [];
  for (const tag of tags.slice(1)) {
    switch (tag) {
      case 'i':
        args.push({ type: 'i', value: r.int32() });
        break;
      case 'f':
        r.need(4);
        args.push({ type: 'f', value: r.view.getFloat32(r.offset) });
        r.offset += 4;
        break;
      case 's':
        args.push({ type: 's', value: r.string() });
        break;
      case 'b': {
        const size = r.int32();
        r.need(size + pad4(size));
        args.push({ type: 'b', value: r.data.slice(r.offset, r.offset + size) });
        r.offset += size + pad4(size);
        break;
      }
      case 'h':
        r.need(8);
        args.push({ type: 'h', value: r.view.getBigInt64(r.offset) });
        r.offset += 8;
        break;
      case 't':
        r.need(8);
        args.push({ type: 't', value: r.view.getBigUint64(r.offset) });
        r.offset += 8;
        break;
      case 'd':
        r.need(8);
        args.push({ type: 'd', value: r.view.getFloat64(r.offset) });
        r.offset += 8;
        break;
      case 'T':
      case 'F':
      case 'N':
      case 'I':
        args.push({ type: tag });
        break;
      default:
        throw new OscError(`unsupported OSC type tag "${tag}"`);
    }
  }
  return { address, args };
}

function readPacket(data: Uint8Array, depth: number): OscPacket {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const r = new Reader(data, view);
  if (data.length >= 8 && data[0] === 0x23 /* # */) {
    if (depth >= MAX_BUNDLE_DEPTH) throw new OscError('OSC bundles nested too deeply');
    if (r.string() !== '#bundle') throw new OscError('bad OSC bundle header');
    r.need(8);
    const timetag = view.getBigUint64(r.offset);
    r.offset += 8;
    const elements: OscPacket[] = [];
    while (!r.atEnd()) {
      const size = r.int32();
      if (size < 4 || size % 4 !== 0) throw new OscError('bad OSC bundle element size');
      r.need(size);
      elements.push(readPacket(data.subarray(r.offset, r.offset + size), depth + 1));
      r.offset += size;
    }
    return { timetag, elements };
  }
  return readMessage(r);
}

/** Decode a datagram. Throws {@link OscError} when it is malformed. */
export function decodeOsc(data: Uint8Array): OscPacket {
  return readPacket(data, 0);
}

/** Every message in a packet, depth first, in order (a bundle's time tags are ignored). */
export function flattenOsc(packet: OscPacket): OscMessage[] {
  if (!isOscBundle(packet)) return [packet];
  return packet.elements.flatMap(flattenOsc);
}

// ---- address pattern matching -----------------------------------------------------------

const partCache = new Map<string, RegExp | null>();

function partToRegExp(part: string): RegExp | null {
  if (partCache.has(part)) return partCache.get(part) ?? null;
  let source = '';
  let valid = true;
  for (let i = 0; i < part.length && valid; i++) {
    const c = part[i] as string;
    if (c === '*') source += '[^/]*';
    else if (c === '?') source += '[^/]';
    else if (c === '[') {
      const close = part.indexOf(']', i + 2);
      if (close === -1) {
        valid = false;
        break;
      }
      let body = part.slice(i + 1, close);
      let negate = '';
      if (body.startsWith('!')) {
        negate = '^';
        body = body.slice(1);
      }
      // Keep ranges (a-z); escape everything else a character class treats specially.
      source += `[${negate}${body.replace(/[\\^\]]/g, '\\$&')}]`;
      i = close;
    } else if (c === '{') {
      const close = part.indexOf('}', i + 1);
      if (close === -1) {
        valid = false;
        break;
      }
      const options = part
        .slice(i + 1, close)
        .split(',')
        .map((o) => o.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
      source += `(?:${options.join('|')})`;
      i = close;
    } else {
      source += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    }
  }
  let regexp: RegExp | null = null;
  if (valid) {
    try {
      regexp = new RegExp(`^${source}$`, 'u');
    } catch {
      regexp = null;
    }
  }
  if (partCache.size > 2000) partCache.clear();
  partCache.set(part, regexp);
  return regexp;
}

/**
 * Does the OSC address `pattern` (with `*`, `?`, `[a-z]`, `[!a-z]`, `{foo,bar}`) match the
 * concrete `address`? Parts are matched one by one between slashes, so `*` never crosses a `/`.
 * (OSC 1.1's `//` path-traversal wildcard is not supported.)
 */
export function oscPatternMatches(pattern: string, address: string): boolean {
  if (pattern === address) return true;
  if (!/[*?[\]{}]/.test(pattern)) return false;
  const patternParts = pattern.split('/');
  const addressParts = address.split('/');
  if (patternParts.length !== addressParts.length) return false;
  for (let i = 0; i < patternParts.length; i++) {
    const p = patternParts[i] as string;
    const a = addressParts[i] as string;
    if (p === a) continue;
    const regexp = partToRegExp(p);
    if (!regexp || !regexp.test(a)) return false;
  }
  return true;
}
