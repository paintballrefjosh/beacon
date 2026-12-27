import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackupStatus, CuelistRecord, Show, Snapshot } from '@beacon/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BACKUP_RETRY_MS,
  BACKUP_START_DELAY_MS,
  BackupService,
} from '../src/backup/backup-service.js';
import { restoreBackup } from '../src/backup/restore-backup.js';
import { runCli } from '../src/cli.js';
import { pruneUpgradeCopies } from '../src/db/prune-upgrade-copies.js';
import { api, createToken, disposeAll, makeServer, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

const HOUR = 60 * 60_000;
let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'beacon-backups-'));
});
afterEach(async () => {
  await disposeAll();
  rmSync(folder, { recursive: true, force: true });
});

const set = (h: Harness, settings: object) => h.ok('settings.update', settings);
const names = () =>
  readdirSync(folder)
    .filter((name) => name.startsWith('Beacon '))
    .sort();
const status = async (h: Harness) => (await h.get<BackupStatus>('/backups')).body;

async function backUp(h: Harness): Promise<BackupStatus> {
  await h.ok('backup.run', {});
  await h.server.services.backups.settled();
  return status(h);
}

/** A backup service on a clock of its own, on the harness's data. */
function scheduled(h: Harness, start: Date) {
  let now = start.getTime();
  const { dataDir, system, catalog } = h.server.services;
  const service = new BackupService({
    dataDir,
    system,
    catalog,
    now: () => now,
    logger: { warn: () => undefined },
  });
  return {
    service,
    /** Move the clock, let the minute timer fire once, and wait for what it starts. */
    async at(date: Date | number) {
      now = typeof date === 'number' ? now + date : date.getTime();
      service.tick();
      await service.settled();
    },
  };
}

describe('backups', () => {
  it('copies everything, and a new computer can be restored from it', async () => {
    const h = await harness();
    await h.ok<CuelistRecord>('cuelist.create', { name: 'Songs', number: 7 });
    const secret = 'pco-secret-123456789';
    const { db } = h.server.services.system;
    db.prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('integrations.pco', ?, '')",
    ).run(JSON.stringify({ appId: 'a', secret, lastTest: null }));
    await set(h, { 'backup.folder': folder });
    const done = await backUp(h);
    expect(done).toMatchObject({ running: false, failure: null, problem: null, nextAt: null });
    expect(done.backups).toHaveLength(1);
    expect(done.last?.name).toBe(done.backups[0]?.name);

    const backup = join(folder, names()[0] ?? '');
    expect(readdirSync(folder)).toContain('How to restore Beacon.txt');
    const copy = readFileSync(join(backup, 'data', 'system.sqlite'));
    expect(copy.includes(secret)).toBe(false);
    expect(copy.includes('integrations.pco')).toBe(false);
    expect(existsSync(join(h.server.services.dataDir, 'backup-work'))).toBe(false);

    // One show comes back with File > Import.
    const shows = readdirSync(join(backup, 'Shows'));
    expect(shows).toHaveLength(1);
    const imported = await h.server.app.inject({
      method: 'POST',
      url: v1('/shows/import?venue=existing'),
      headers: { cookie: h.admin.cookie, 'content-type': 'application/octet-stream' },
      payload: readFileSync(join(backup, 'Shows', shows[0] ?? '')),
    });
    expect(imported.statusCode).toBeLessThan(300);

    const dataDir = mkdtempSync(join(tmpdir(), 'beacon-restored-'));
    try {
      // Something is there already, as after a first start on the new computer.
      writeFileSync(join(dataDir, 'system.sqlite'), 'old');
      const out: string[] = [];
      const io = { out: (line: string) => out.push(line), err: (line: string) => out.push(line) };
      const code = await runCli(
        ['restore-backup', '--from', folder, '--data-dir', dataDir],
        {},
        io,
      );
      expect(out.join('\n')).toContain(`Restored ${backup} (1 shows)`);
      expect(code).toBe(0);
      const aside = readdirSync(dataDir).find((name) => name.startsWith('replaced-')) ?? '';
      expect(readFileSync(join(dataDir, aside, 'system.sqlite'), 'utf8')).toBe('old');

      // It has the show and its cuelist, the accounts, and nobody is still signed in.
      const server = await makeServer({ dataDir });
      const old = await api(server, 'GET', v1('/auth/me'), { cookie: h.admin.cookie });
      expect(old.status).toBe(401);
      expect(server.services.system.users.list().map((user) => user.name)).toContain('admin-a');
      expect(server.services.catalog.shows.list().map((show) => show.id)).toEqual([h.show.id]);
      const lists = server.services.catalog.shows
        .handle(h.show.id)
        .prepare("SELECT data FROM cuelists WHERE data LIKE '%Songs%'")
        .all();
      expect(lists).toHaveLength(1);
      // It goes on with the same backups instead of leaving the old ones behind for ever.
      expect((await server.services.backups.status()).backups).toHaveLength(1);
      await server.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('refuses a folder it cannot use, at once', async () => {
    const h = await harness();
    const refused = async (path: string) => {
      await set(h, { 'backup.folder': path });
      const answer = await h.run<{ error: { details: { problem: string } } }>('backup.run', {});
      expect(answer.status).toBe(409);
      expect((await status(h)).problem).toBe(answer.body.error.details.problem);
      return answer.body.error.details.problem;
    };
    expect(await refused('')).toBe('unset');
    expect(await refused('backups')).toBe('notAbsolute');
    expect(await refused(join(folder, 'nope'))).toBe('missing');
    const inside = join(h.server.services.dataDir, 'mine');
    mkdirSync(inside);
    expect(await refused(inside)).toBe('insideData');
    expect(existsSync(join(folder, 'nope'))).toBe(false);
  });

  it('is for people who may change the settings', async () => {
    const h = await harness();
    const token = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    const as = { token: token.secret };
    expect((await api(h.server, 'GET', v1('/backups'), as)).status).toBe(403);
    expect(
      (await api(h.server, 'POST', v1('/commands/backup.run'), { ...as, body: {} })).status,
    ).toBe(403);
  });

  it('runs every day at the time set, and catches up after the computer was off', async () => {
    const h = await harness();
    await set(h, { 'backup.enabled': true, 'backup.folder': folder, 'backup.time': '03:00' });
    const s = scheduled(h, new Date(2026, 0, 5, 9, 0));
    await s.at(BACKUP_START_DELAY_MS - 1);
    expect(names()).toEqual([]);
    await s.at(1); // the first one does not wait for the night
    expect(names()).toHaveLength(1);
    expect((await s.service.status()).nextAt).toBe(new Date(2026, 0, 6, 3, 0).toISOString());
    await s.at(new Date(2026, 0, 6, 2, 59));
    expect(names()).toHaveLength(1);
    await s.at(new Date(2026, 0, 6, 3, 0));
    await s.at(HOUR);
    expect(names()).toHaveLength(2);
    // Off for three days: one backup, not three.
    await s.at(new Date(2026, 0, 9, 8, 0));
    await s.at(HOUR);
    expect(names()).toHaveLength(3);
    await set(h, { 'backup.enabled': false });
    await s.at(new Date(2026, 0, 12, 8, 0));
    expect(names()).toHaveLength(3);
  });

  it('keeps the newest, and never deletes what is not its own', async () => {
    const h = await harness();
    await set(h, { 'backup.enabled': true, 'backup.folder': folder, 'backup.keep': 2 });
    const other = join(folder, 'Beacon 2020-01-01 03-00-00');
    mkdirSync(other);
    const manifest = { format: 1, serverId: 'other', createdAt: '2020-01-01T03:00:00.000Z' };
    writeFileSync(
      join(other, 'backup.json'),
      JSON.stringify({ ...manifest, version: '1', bytes: 1, shows: [] }),
    );
    mkdirSync(join(folder, 'Beacon photos'));
    const s = scheduled(h, new Date(2026, 0, 1, 1, 0));
    for (const day of [2, 3, 4, 5]) await s.at(new Date(2026, 0, day, 3, 0));
    expect(names()).toEqual([
      'Beacon 2020-01-01 03-00-00',
      'Beacon 2026-01-04 03-00-00',
      'Beacon 2026-01-05 03-00-00',
      'Beacon photos',
    ]);
    expect((await s.service.status()).backups).toHaveLength(2);
  });

  it('reports a drive that went away, writes nothing, and tries again', async () => {
    const h = await harness();
    await set(h, { 'backup.enabled': true, 'backup.folder': folder });
    const s = scheduled(h, new Date(2026, 0, 1, 1, 0));
    await s.at(new Date(2026, 0, 2, 3, 0));
    // The drive is unplugged: its mount folder is still there, but empty.
    for (const name of readdirSync(folder)) rmSync(join(folder, name), { recursive: true });
    await s.at(new Date(2026, 0, 3, 3, 0));
    expect(readdirSync(folder)).toEqual([]);
    expect((await s.service.status()).failure?.problem).toBe('empty');
    rmSync(folder, { recursive: true });
    await s.at(BACKUP_RETRY_MS - 1);
    expect((await s.service.status()).failure?.problem).toBe('empty');
    await s.at(1);
    expect((await s.service.status()).failure?.problem).toBe('missing');
    expect(existsSync(folder)).toBe(false);
    // Back again. "Back up now" also starts afresh in a folder somebody emptied.
    mkdirSync(folder);
    await s.service.runNow();
    await s.service.settled();
    expect((await s.service.status()).failure).toBeNull();
    expect(names()).toHaveLength(1);
  });

  it('backs up the rest when one show file is damaged', async () => {
    const h = await harness();
    const damaged = '11111111-1111-4111-8111-111111111111.sqlite';
    writeFileSync(join(h.server.services.dataDir, 'shows', damaged), 'not a database');
    await set(h, { 'backup.folder': folder });
    expect((await backUp(h)).failure).toBeNull();
    const data = join(folder, names()[0] ?? '', 'data', 'shows');
    expect(readFileSync(join(data, damaged), 'utf8')).toBe('not a database');
    expect(readdirSync(data)).toHaveLength(2);
  });

  it('leaves the present data alone when a restore cannot work', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'beacon-present-'));
    try {
      writeFileSync(join(dataDir, 'system.sqlite'), 'mine');
      await expect(restoreBackup({ dataDir, from: folder })).rejects.toThrow('not a Beacon backup');
      const bad = join(folder, 'Beacon 2026-01-01 03-00-00');
      mkdirSync(join(bad, 'data'), { recursive: true });
      writeFileSync(join(bad, 'data', 'system.sqlite'), 'broken');
      writeFileSync(
        join(bad, 'backup.json'),
        JSON.stringify({
          format: 1,
          serverId: 's',
          createdAt: '',
          version: '',
          bytes: 0,
          shows: [],
        }),
      );
      await expect(restoreBackup({ dataDir, from: bad })).rejects.toThrow();
      const run = { pid: process.pid, port: 1 };
      const h = await harness();
      await set(h, { 'backup.folder': folder });
      await backUp(h);
      writeFileSync(join(dataDir, 'server.run.json'), JSON.stringify(run));
      await expect(restoreBackup({ dataDir, from: folder })).rejects.toThrow('Stop it first');
      expect(readFileSync(join(dataDir, 'system.sqlite'), 'utf8')).toBe('mine');
      expect(readdirSync(dataDir).sort()).toEqual(['server.run.json', 'system.sqlite']);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('cleaning up', () => {
  it('deletes snapshots, for people who manage shows', async () => {
    const h = await harness();
    const made = [];
    for (const name of ['A', 'B', 'C'])
      made.push(await h.ok<Snapshot>('snapshot.create', { name }));
    const token = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    const [a, b] = made.map((snapshot) => snapshot.id);
    const refused = await api(h.server, 'POST', v1('/commands/snapshot.delete'), {
      token: token.secret,
      body: { snapshotIds: [a] },
    });
    expect(refused.status).toBe(403);
    expect(await h.ok('snapshot.delete', { snapshotIds: [a, b, a] })).toEqual({
      snapshotIds: [a, b],
    });
    expect(await h.ok('snapshot.delete', { snapshotIds: [a] })).toEqual({ snapshotIds: [] });
    const left = (await h.get<Snapshot[]>('/snapshots')).body;
    expect(left.map((snapshot) => snapshot.name)).toEqual(['C']);
    expect((await h.get<Show[]>('/shows')).body).toHaveLength(1);
  });

  it('keeps the newest three copies from before an upgrade, per file', async () => {
    const copy = (file: string, version: number, day: number) =>
      `${file}.v${version}.2026-01-0${day}T03-00-00-000Z.sqlite`;
    const all = [1, 2, 3, 4, 5].map((day) => copy('system', day, day));
    for (const name of [...all, copy('show', 1, 1), 'mine.sqlite']) {
      writeFileSync(join(folder, name), '');
    }
    expect((await pruneUpgradeCopies(folder)).sort()).toEqual(all.slice(0, 2));
    expect(readdirSync(folder).sort()).toEqual(
      [...all.slice(2), copy('show', 1, 1), 'mine.sqlite'].sort(),
    );
    expect(await pruneUpgradeCopies(join(folder, 'none'))).toEqual([]);
  });
});
