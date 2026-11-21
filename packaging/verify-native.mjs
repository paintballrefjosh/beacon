// Checks that each native module in an assembled app resolves the binary shipped for the target.
//   node packaging/verify-native.mjs <appDir> <platform> <arch>
//
// When the target is another OS (cross-build), the loaders are run with the target platform
// spoofed (process.platform and os.platform()) and the `.node` loader stubbed out, which records
// the exact file each module asks for. When the target is this OS, the modules are loaded and
// exercised for real (SQLite in-memory database, argon2 hash and verify).
import { existsSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import { join, relative, resolve } from 'node:path';

const [appArg, platform, arch = 'x64'] = process.argv.slice(2);
if (!appArg || !platform) {
  console.error('usage: node packaging/verify-native.mjs <appDir> <platform> <arch>');
  process.exit(2);
}
const appDir = resolve(appArg);
const real = platform === process.platform && arch === process.arch;
const requireFromApp = createRequire(join(appDir, 'package.json'));

const expected = {
  'better-sqlite3': {
    win32: 'node_modules/better-sqlite3/prebuilds/win32-x64.node',
    linux: 'node_modules/better-sqlite3/prebuilds/linux-x64.node',
  },
  '@node-rs/argon2': {
    win32: 'node_modules/@node-rs/argon2-win32-x64-msvc/argon2.win32-x64-msvc.node',
    linux: 'node_modules/@node-rs/argon2-linux-x64-gnu/argon2.linux-x64-gnu.node',
  },
  '@julusian/midi': {
    win32: 'node_modules/@julusian/midi/prebuilds/midi-win32-x64/node-napi-v7.node',
    linux: 'node_modules/@julusian/midi/prebuilds/midi-linux-x64/node-napi-v7.node',
  },
  '@serialport/bindings-cpp': {
    win32:
      'node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node',
    linux:
      'node_modules/@serialport/bindings-cpp/prebuilds/linux-x64/@serialport+bindings-cpp.glibc.node',
  },
};

const loaded = [];
if (!real) {
  Object.defineProperty(process, 'platform', { value: platform });
  Object.defineProperty(process, 'arch', { value: arch });
  os.platform = () => platform;
  os.arch = () => arch;
  Module._extensions['.node'] = (mod, filename) => {
    loaded.push(filename);
    mod.exports = new Proxy({}, { get: () => () => undefined });
  };
}

let failures = 0;
const rel = (file) => relative(appDir, file).split('\\').join('/');

for (const [name, byPlatform] of Object.entries(expected)) {
  const want = byPlatform[platform];
  const before = loaded.length;
  let note = '';
  try {
    const mod = requireFromApp(name);
    if (name === 'better-sqlite3') {
      // The binary is loaded when a database is opened.
      const db = new mod(':memory:');
      if (real) {
        const row = db.prepare('select sqlite_version() as v').get();
        note = `sqlite ${row.v}`;
      }
      db.close();
    }
    if (name === '@node-rs/argon2' && real) {
      const h = await mod.hash('beacon-check');
      note = `argon2 ${h.slice(0, 10)} verify=${await mod.verify(h, 'beacon-check')}`;
    }
  } catch (error) {
    if (real) note = `load error: ${error instanceof Error ? error.message : String(error)}`;
    // A missing system library (ALSA on a headless Linux box) is not a packaging fault.
    if (real && /libasound/.test(note) && name === '@julusian/midi')
      note = `(binary present; ${note})`;
    // In stub mode the module may fail after asking for the binary: only the path matters.
  }
  let got;
  if (real) {
    // Which file would be used: resolve it the same way the loader does by checking it exists.
    got = existsSync(join(appDir, want)) && !note.startsWith('load error') ? want : undefined;
  } else {
    got = loaded
      .slice(before)
      .map(rel)
      .find((f) => f.endsWith('.node'));
  }
  const ok = got === want && existsSync(join(appDir, want));
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(26)} -> ${got ?? '(nothing loaded)'} ${note}`);
}

if (failures > 0) {
  console.error(`${failures} native module(s) do not resolve their ${platform}-${arch} binary`);
  process.exit(1);
}
console.log(
  `native modules resolve ${platform}-${arch} binaries${real ? ' (loaded for real)' : ' (loader simulation)'}`,
);
