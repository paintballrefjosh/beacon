import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { zip } from '../src/catalog/show-export.js';
import {
  api,
  createShow,
  createUserAndLogin,
  createVenue,
  disposeAll,
  makeServer,
  makeTempDir,
  v1,
} from './helpers.js';

afterEach(disposeAll);

/** Read the entries of a stored zip from its central directory. */
function unzip(data: Buffer): Map<string, Buffer> {
  const end = data.length - 22;
  expect(data.readUInt32LE(end)).toBe(0x06054b50);
  const count = data.readUInt16LE(end + 10);
  let at = data.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(data.readUInt32LE(at)).toBe(0x02014b50);
    const size = data.readUInt32LE(at + 20);
    const nameLength = data.readUInt16LE(at + 28);
    const local = data.readUInt32LE(at + 42);
    const name = data.toString('utf8', at + 46, at + 46 + nameLength);
    const start = local + 30 + data.readUInt16LE(local + 26);
    const body = data.subarray(start, start + size);
    expect(crc32(body)).toBe(data.readUInt32LE(at + 16));
    out.set(name, body);
    at += 46 + nameLength;
  }
  return out;
}

describe('show export', () => {
  it('writes a zip whose entries read back', () => {
    const entries = unzip(zip([{ name: 'a.txt', data: Buffer.from('hello') }]));
    expect(entries.get('a.txt')?.toString()).toBe('hello');
  });

  it('downloads the show and its venue as a .beaconshow archive', async () => {
    const server = await makeServer();
    const { cookie } = await createUserAndLogin(server, 'admin');
    const venue = await createVenue(server, cookie);
    const show = await createShow(server, cookie, venue.id, 'Easter / Sunday');
    const res = await server.app.inject({
      method: 'GET',
      url: v1(`/shows/${show.id}/export`),
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(String(res.headers['content-disposition'])).toContain(
      `filename*=UTF-8''${encodeURIComponent('Easter  Sunday.beaconshow')}`,
    );
    const entries = unzip(res.rawPayload);
    expect([...entries.keys()].sort()).toEqual(['manifest.json', 'show.sqlite', 'venue.sqlite']);
    const manifest = JSON.parse(entries.get('manifest.json')?.toString() ?? '{}') as unknown;
    expect(manifest).toMatchObject({
      format: 1,
      show: { id: show.id, name: 'Easter / Sunday' },
      venue: { id: venue.id },
    });
    // The databases are real SQLite files.
    const dir = makeTempDir();
    const file = join(dir, 'show.sqlite');
    writeFileSync(file, entries.get('show.sqlite') ?? Buffer.alloc(0));
    const db = new Database(file, { readonly: true });
    const row = db.prepare('select count(*) as n from sqlite_master').get() as { n: number };
    expect(row.n).toBeGreaterThan(0);
    db.close();
  });

  it('needs show.manage', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const venue = await createVenue(server, admin.cookie);
    const show = await createShow(server, admin.cookie, venue.id);
    const operator = await createUserAndLogin(server, 'operator', 'op');
    const res = await api(server, 'GET', v1(`/shows/${show.id}/export`), {
      cookie: operator.cookie,
    });
    expect(res.status).toBe(403);
  });
});
