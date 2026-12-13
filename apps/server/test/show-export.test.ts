import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import type { Show, Venue } from '@beacon/core';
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
import type { TestServer } from './helpers.js';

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

describe('show import', () => {
  type Imported = { show: Show; venue: Venue; venueImported: boolean };
  const post = async (server: TestServer, cookie: string, body: Buffer, query = '') => {
    const res = await server.app.inject({
      method: 'POST',
      url: v1(`/shows/import${query}`),
      headers: { cookie, 'content-type': 'application/x-beaconshow' },
      payload: body,
    });
    return { status: res.statusCode, body: res.json<Imported & { error?: { message: string } }>() };
  };
  const exported = async (server: TestServer, cookie: string, showId: string) =>
    (await server.app.inject({ url: v1(`/shows/${showId}/export`), headers: { cookie } }))
      .rawPayload;
  const setup = async () => {
    const server = await makeServer();
    const { cookie } = await createUserAndLogin(server, 'admin');
    const venue = await createVenue(server, cookie);
    const show = await createShow(server, cookie, venue.id, 'Easter');
    return { server, cookie, venue, show };
  };
  /** Change a database of an export and pack it again. */
  const tampered = (file: Buffer, name: string, sql: string): Buffer => {
    const path = join(makeTempDir(), 'db.sqlite');
    const entries = unzip(file);
    writeFileSync(path, entries.get(name) ?? Buffer.alloc(0));
    const db = new Database(path);
    db.pragma('journal_mode = DELETE');
    db.exec(sql);
    db.close();
    entries.set(name, readFileSync(path));
    return zip([...entries].map(([entry, data]) => ({ name: entry, data })));
  };

  it('brings a show and its venue to another computer', async () => {
    const from = await setup();
    const { catalog } = from.server.services;
    const venueDb = catalog.venues.handle(from.venue.id);
    venueDb
      .prepare('INSERT OR REPLACE INTO plan (id, data) VALUES (?, ?)')
      .run(from.venue.id, JSON.stringify({ id: from.venue.id, widthM: 33 }));
    const file = await exported(from.server, from.cookie, from.show.id);

    const to = await makeServer();
    const admin = await createUserAndLogin(to, 'admin');
    const res = await post(to, admin.cookie, file);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ show: { name: 'Easter' }, venueImported: true });
    expect(res.body.show.id).not.toBe(from.show.id);
    expect(res.body.show.venueId).toBe(res.body.venue.id);
    expect(res.body.venue.plan).toEqual(catalog.venues.require(from.venue.id).plan);

    const tables = ['cuelists', 'cues', 'presets'];
    for (const table of tables) {
      const all = `SELECT * FROM ${table} ORDER BY id`;
      expect(to.services.catalog.shows.handle(res.body.show.id).prepare(all).all()).toEqual(
        catalog.shows.handle(from.show.id).prepare(all).all(),
      );
    }
    const opened = await api(to, 'POST', v1(`/shows/${res.body.show.id}/open`), {
      cookie: admin.cookie,
    });
    expect(opened.status).toBe(200);
    expect(to.services.system.audit.query({ command: 'show.import' })[0]?.ok).toBe(true);
  });

  it('adds a copy next to the original, or uses the venue that is already here', async () => {
    const { server, cookie, show, venue } = await setup();
    const file = await exported(server, cookie, show.id);
    const copy = await post(server, cookie, file);
    expect(copy.body.show.name).toBe('Easter (imported)');
    expect(copy.body.venue.name).toBe(`${venue.name} (imported)`);
    const again = await post(server, cookie, file, '?venue=existing');
    expect(again.body.show).toMatchObject({ name: 'Easter (imported 2)', venueId: venue.id });
    expect(again.body.venueImported).toBe(false);
    expect(server.services.catalog.venues.list()).toHaveLength(2);

    const other = await makeServer();
    const admin = await createUserAndLogin(other, 'admin');
    expect((await post(other, admin.cookie, file, '?venue=existing')).status).toBe(409);
    expect(other.services.catalog.shows.list()).toHaveLength(0);
  });

  it('refuses files that are not a usable export and leaves nothing behind', async () => {
    const { server, cookie, show } = await setup();
    const file = await exported(server, cookie, show.id);
    const trigger = 'CREATE TRIGGER evil AFTER INSERT ON cues BEGIN DELETE FROM cuelists; END;';
    const bad: [string, Buffer, RegExp][] = [
      ['not a zip', Buffer.from('hello'), /not a Beacon show file/],
      ['another zip', zip([{ name: 'a.txt', data: Buffer.from('x') }]), /not a Beacon show/],
      ['a trigger', tampered(file, 'show.sqlite', trigger), /not a Beacon show/],
      ['a bad id', tampered(file, 'venue.sqlite', "UPDATE venue SET id='../x'"), /not a Beacon/],
      ['a newer schema', tampered(file, 'show.sqlite', 'PRAGMA user_version = 999'), /newer/],
    ];
    for (const [what, body, message] of bad) {
      const res = await post(server, cookie, body);
      expect(res.status, what).toBe(400);
      expect(res.body.error?.message, what).toMatch(message);
    }
    expect(server.services.catalog.shows.list()).toHaveLength(1);
    expect(server.services.catalog.venues.list()).toHaveLength(1);

    const operator = await createUserAndLogin(server, 'operator', 'op');
    expect((await post(server, operator.cookie, file)).status).toBe(403);
  });
});
