import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { PcoStatus } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { protectDataDir } from '../src/system/protect-data-dir.js';
import { SECRET_KEY_FILE, SecretBox } from '../src/system/secret-box.js';
import { SystemDb } from '../src/system/system-db.js';
import { disposeAll, makeServer, makeTempDir } from './helpers.js';
import { MockPco } from './pco-mock.js';

afterEach(disposeAll);

const mode = (path: string) => statSync(path).mode & 0o777;

describe.skipIf(process.platform === 'win32')('data folder permissions', () => {
  it('closes a folder that others could open, at every start', () => {
    const dir = join(makeTempDir(), 'data');
    new SystemDb(dir).close();
    expect(mode(dir)).toBe(0o700);
    chmodSync(dir, 0o775);
    chmodSync(join(dir, 'system.sqlite'), 0o664);

    const system = new SystemDb(dir);
    system.settings.set('showLock', false);
    expect(system.unprotected).toEqual([]);
    expect(mode(dir)).toBe(0o700);
    const files = readdirSync(dir).filter((name) => name.startsWith('system.sqlite'));
    expect(files).toContain('system.sqlite-wal');
    for (const file of files) expect(mode(join(dir, file)), file).toBe(0o600);
    system.close();
  });

  it('leaves a shared folder as it is, but closes the files and says so', () => {
    const dir = join(makeTempDir(), 'tmp');
    mkdirSync(dir);
    chmodSync(dir, 0o1777);
    const system = new SystemDb(dir);
    expect(system.unprotected).toEqual([dir]);
    expect(statSync(dir).mode & 0o1777).toBe(0o1777);
    expect(mode(join(dir, 'system.sqlite'))).toBe(0o600);
    system.close();

    const before = mode(homedir());
    expect(protectDataDir(homedir(), [])).toEqual([homedir()]);
    expect(mode(homedir())).toBe(before);
  });
});

describe('SecretBox', () => {
  it('opens only with the same key and purpose', () => {
    const dir = makeTempDir();
    const box = new SecretBox(dir);
    const sealed = box.seal('geheim ü', 'a');
    expect(sealed).not.toContain(Buffer.from('geheim').toString('base64').slice(0, 6));
    expect(new SecretBox(dir).open(sealed, 'a')).toBe('geheim ü');
    expect(box.open(sealed, 'b')).toBeUndefined();
    expect(box.open('', 'a')).toBeUndefined();
    const changed = Buffer.from(sealed, 'base64');
    changed[changed.length - 1] = (changed.at(-1) ?? 0) ^ 1;
    expect(box.open(changed.toString('base64'), 'a')).toBeUndefined();
    expect(new SecretBox(makeTempDir()).open(sealed, 'a')).toBeUndefined();
    if (process.platform !== 'win32') expect(mode(join(dir, SECRET_KEY_FILE))).toBe(0o600);
  });
});

describe('the stored Planning Center secret', () => {
  it('of an older Beacon is encrypted at the next start and keeps working', async () => {
    const mock = await new MockPco().start();
    const dataDir = makeTempDir();
    const pco = { baseUrl: mock.url };
    const old = new SystemDb(dataDir);
    const write = old.db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('integrations.pco', ?, '')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    );
    // Written twice, so the file also has a left-over copy.
    write.run(JSON.stringify({ appId: mock.appId, secret: `${mock.secret}x`, lastTest: null }));
    write.run(JSON.stringify({ appId: mock.appId, secret: mock.secret, lastTest: null }));
    old.close();
    const leaks = () =>
      readdirSync(dataDir)
        .filter((name) => statSync(join(dataDir, name)).isFile())
        .filter((name) => readFileSync(join(dataDir, name)).includes(mock.secret));
    expect(leaks()).toEqual(['system.sqlite']);

    const first = await makeServer({ dataDir, pco });
    expect(leaks()).toEqual([]);
    expect((await first.services.pco.test()).lastTest?.ok).toBe(true);
    await first.close();

    const second = await makeServer({ dataDir, pco });
    const status: PcoStatus = await second.services.pco.test();
    expect(status).toMatchObject({ configured: true, appId: mock.appId, lastTest: { ok: true } });
    expect(leaks()).toEqual([]);
    await second.close();

    // A key that cannot be read (here: a folder) does not keep Beacon from starting.
    rmSync(join(dataDir, SECRET_KEY_FILE));
    mkdirSync(join(dataDir, SECRET_KEY_FILE));
    const unreadable = await makeServer({ dataDir, pco });
    expect(unreadable.services.pco.status().configured).toBe(false);
    await unreadable.close();
    rmSync(join(dataDir, SECRET_KEY_FILE), { recursive: true });

    // Without the key it has to be connected again, and that works.
    const third = await makeServer({ dataDir, pco });
    expect(third.services.pco.status().configured).toBe(false);
    const again = await third.services.pco.configure(mock.appId, mock.secret);
    expect(again.lastTest?.ok).toBe(true);
  });
});
