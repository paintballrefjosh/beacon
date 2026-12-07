import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { Catalog } from './catalog.js';
import { snapshotSourceOf } from './restore-points.js';

/** Format of the export archive; bump when its layout changes. */
export const SHOW_EXPORT_FORMAT = 1;

export interface ShowExport {
  /** A file name for the download: the show's name, made safe, with `.beaconshow`. */
  fileName: string;
  /** A zip archive: `show.sqlite`, `venue.sqlite` and `manifest.json`. */
  data: Buffer;
}

/**
 * A copy of a show to keep or move to another computer (SPEC §9, File > Export): the show's and
 * its venue's databases, copied with SQLite's online backup so a show that is open and being
 * edited exports consistently, packed in a plain (stored, uncompressed) zip archive.
 */
export async function exportShow(
  catalog: Catalog,
  showId: string,
  now: () => Date = () => new Date(),
): Promise<ShowExport> {
  const source = snapshotSourceOf(catalog, showId);
  const dir = mkdtempSync(join(tmpdir(), 'beacon-export-'));
  try {
    await source.show.db.backup(join(dir, 'show.sqlite'));
    await source.venue.db.backup(join(dir, 'venue.sqlite'));
    const manifest = {
      format: SHOW_EXPORT_FORMAT,
      exportedAt: now().toISOString(),
      show: { id: source.show.id, name: source.show.name },
      venue: { id: source.venue.id, name: source.venue.name },
    };
    const data = zip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
      { name: 'show.sqlite', data: readFileSync(join(dir, 'show.sqlite')) },
      { name: 'venue.sqlite', data: readFileSync(join(dir, 'venue.sqlite')) },
    ]);
    const safe = source.show.name.replace(/[^\p{L}\p{N} ._-]+/gu, '').trim() || 'show';
    return { fileName: `${safe}.beaconshow`, data };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface ZipEntry {
  name: string;
  data: Buffer;
}

/** A zip archive of stored (uncompressed) entries; enough for a few files under 4 GiB. */
export function zip(entries: readonly ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const size = entry.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(0, 10); // time, date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(size, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, entry.data);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4); // version made by
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt32LE(0, 12);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(size, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + size;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}
