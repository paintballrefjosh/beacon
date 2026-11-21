// Minimal ZIP reader and writer (deflate/store, no ZIP64, no encryption), so the packaging
// script needs no zip tool and no dependency. Written entries use forward slashes and UTF-8
// names, which Windows Explorer and PowerShell's Expand-Archive read correctly.
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const MAX_U32 = 0xffffffff;

function dosDateTime(date) {
  const year = Math.max(date.getFullYear(), 1980);
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/**
 * Stream a zip to `outPath`. `add(name, data, { mode })` compresses one file; `finish()` writes
 * the central directory. Entries are written as they are added, so memory stays at one file.
 */
export class ZipWriter {
  constructor(outPath, { date = new Date() } = {}) {
    this.stream = createWriteStream(outPath);
    this.offset = 0;
    this.entries = [];
    this.stamp = dosDateTime(date);
  }

  async #write(buffer) {
    this.offset += buffer.length;
    if (!this.stream.write(buffer)) await once(this.stream, 'drain');
  }

  async add(name, data, { mode = 0o644 } = {}) {
    if (name.includes('\\') || name.startsWith('/')) throw new Error(`bad zip entry name: ${name}`);
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    let method = 8;
    let body = deflateRawSync(data, { level: 9 });
    if (body.length >= data.length) {
      method = 0;
      body = data;
    }
    if (this.offset > MAX_U32 || body.length > MAX_U32 || data.length > MAX_U32) {
      throw new Error('archive too large for plain ZIP');
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL, 0);
    header.writeUInt16LE(20, 4); // version needed
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(this.stamp.time, 10);
    header.writeUInt16LE(this.stamp.day, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    this.entries.push({
      nameBytes,
      method,
      crc,
      compressed: body.length,
      size: data.length,
      offset: this.offset,
      mode,
    });
    await this.#write(header);
    await this.#write(nameBytes);
    await this.#write(body);
  }

  async finish() {
    const cdStart = this.offset;
    for (const e of this.entries) {
      const h = Buffer.alloc(46);
      h.writeUInt32LE(SIG_CENTRAL, 0);
      h.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, v2.0
      h.writeUInt16LE(20, 6);
      h.writeUInt16LE(0x0800, 8);
      h.writeUInt16LE(e.method, 10);
      h.writeUInt16LE(this.stamp.time, 12);
      h.writeUInt16LE(this.stamp.day, 14);
      h.writeUInt32LE(e.crc, 16);
      h.writeUInt32LE(e.compressed, 20);
      h.writeUInt32LE(e.size, 24);
      h.writeUInt16LE(e.nameBytes.length, 28);
      h.writeUInt32LE(((0o100000 | e.mode) << 16) >>> 0, 38); // unix mode in external attrs
      h.writeUInt32LE(e.offset, 42);
      await this.#write(h);
      await this.#write(e.nameBytes);
    }
    const cdSize = this.offset - cdStart;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    await this.#write(eocd);
    this.stream.end();
    await once(this.stream, 'finish');
    return this.entries.length;
  }
}

/** Parse the central directory of a zip held in memory. Returns `{ name, read() }` entries. */
export function readZip(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 0xffff); i--) {
    if (buffer.readUInt32LE(i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory record)');
  const count = buffer.readUInt16LE(eocd + 10);
  let p = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === MAX_U32) throw new Error('ZIP64 archives are not supported');
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(p) !== SIG_CENTRAL) throw new Error('corrupt zip central directory');
    const method = buffer.readUInt16LE(p + 10);
    const crc = buffer.readUInt32LE(p + 16);
    const compressed = buffer.readUInt32LE(p + 20);
    const size = buffer.readUInt32LE(p + 24);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const name = buffer.toString('utf8', p + 46, p + 46 + nameLen);
    entries.push({
      name,
      size,
      read() {
        if (buffer.readUInt32LE(localOffset) !== SIG_LOCAL)
          throw new Error(`corrupt entry ${name}`);
        const start =
          localOffset +
          30 +
          buffer.readUInt16LE(localOffset + 26) +
          buffer.readUInt16LE(localOffset + 28);
        const raw = buffer.subarray(start, start + compressed);
        const data = method === 8 ? inflateRawSync(raw) : method === 0 ? raw : null;
        if (!data) throw new Error(`unsupported zip method ${method} for ${name}`);
        if (data.length !== size || crc32(data) !== crc) throw new Error(`CRC mismatch in ${name}`);
        return data;
      },
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
