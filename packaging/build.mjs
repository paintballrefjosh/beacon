// Beacon packaging: assembles a self-contained server (Node runtime + production app + web UI +
// native modules for ONE target) and writes dist-packages/beacon-<version>-<target>.zip.
//
//   node packaging/build.mjs [--target win-x64|linux-x64] [--skip-build] [--no-library] [--version <v>]
//   pnpm package:win          (= --target win-x64)
//   pnpm package:linux        (= --target linux-x64; used to test the assembly on a Linux box)
//
// Cross-building works from Linux or Windows: nothing is compiled. Native modules ship prebuilt
// binaries, and the one optional npm package we need (argon2's platform binary) is downloaded
// and verified against the integrity hash recorded in pnpm-lock.yaml.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ZipWriter, readZip } from './lib/zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG = join(ROOT, 'packaging');
const CACHE = join(PKG, '.cache');
const OUT_DIR = join(ROOT, 'dist-packages');
const NODE_VERSION = '24.22.3';

const TARGETS = {
  'win-x64': {
    platform: 'win32',
    nodeFile: `node-v${NODE_VERSION}-win-x64.zip`,
    nodeBinary: 'node.exe',
    argon2: '@node-rs/argon2-win32-x64-msvc',
    sqlite: 'win32-x64.node',
    midi: 'midi-win32-x64',
    serial: 'win32-x64',
  },
  'linux-x64': {
    platform: 'linux',
    nodeFile: `node-v${NODE_VERSION}-linux-x64.tar.xz`,
    nodeBinary: 'node',
    argon2: '@node-rs/argon2-linux-x64-gnu',
    sqlite: 'linux-x64.node',
    midi: 'midi-linux-x64',
    serial: 'linux-x64',
  },
};

const { values: args } = parseArgs({
  options: {
    target: { type: 'string', default: 'win-x64' },
    'skip-build': { type: 'boolean', default: false },
    'no-library': { type: 'boolean', default: false },
    version: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
if (args.help) {
  console.log(
    'usage: node packaging/build.mjs [--target win-x64|linux-x64] [--skip-build] [--no-library] [--version <v>]',
  );
  process.exit(0);
}
const target = TARGETS[args.target];
if (!target) {
  console.error(`unknown --target "${args.target}" (use ${Object.keys(TARGETS).join(' or ')})`);
  process.exit(2);
}
const isWin = target.platform === 'win32';
// package.json holds major.minor.0 (npm needs three numbers); Beacon versions are major.minor.
const fullVersion =
  args.version ?? JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0';
const version = fullVersion.replace(/^(\d+\.\d+)\.0(?=$|-)/, '$1');
const packageName = `beacon-${version}-${args.target}`;

const log = (msg) => console.log(`[package:${args.target}] ${msg}`);

function run(cmd, cmdArgs, options = {}) {
  const r = spawnSync(cmd, cmdArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...options,
  });
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} failed (exit ${r.status})`);
}

async function download(url, file) {
  if (existsSync(file)) return;
  log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.part`, Buffer.from(await res.arrayBuffer()));
  renameSync(`${file}.part`, file);
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Cached, checksum-verified Node.js runtime archive. */
async function fetchNode() {
  const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
  const sums = join(CACHE, `node-v${NODE_VERSION}-SHASUMS256.txt`);
  await download(`${base}/SHASUMS256.txt`, sums);
  const line = readFileSync(sums, 'utf8')
    .split('\n')
    .find((l) => l.trim().endsWith(`  ${target.nodeFile}`));
  if (!line) throw new Error(`${target.nodeFile} is not listed in SHASUMS256.txt`);
  const expected = line.trim().split(/\s+/)[0];
  const file = join(CACHE, target.nodeFile);
  await download(`${base}/${target.nodeFile}`, file);
  const actual = sha256(readFileSync(file));
  if (actual !== expected) {
    rmSync(file, { force: true });
    throw new Error(`SHA-256 mismatch for ${target.nodeFile}: expected ${expected}, got ${actual}`);
  }
  log(`verified ${target.nodeFile} (sha256 ${actual})`);
  return file;
}

/** Put the Node runtime and its LICENSE into `dest` (`node.exe` or `node`). */
function installNode(archive, dest) {
  mkdirSync(join(dest, 'licenses'), { recursive: true });
  if (isWin) {
    const entries = readZip(readFileSync(archive));
    const exe = entries.find((e) => e.name.endsWith('/node.exe'));
    const license = entries.find((e) => e.name.endsWith('/LICENSE'));
    if (!exe || !license) throw new Error('node.exe or LICENSE not found in the Node zip');
    writeFileSync(join(dest, 'node.exe'), exe.read());
    writeFileSync(join(dest, 'licenses', 'node-LICENSE.txt'), license.read());
  } else {
    const top = `node-v${NODE_VERSION}-linux-x64`;
    run('tar', ['-xJf', archive, '-C', dest, '--strip-components=2', `${top}/bin/node`], {
      shell: false,
    });
    run('tar', ['-xJf', archive, '-C', dest, '--strip-components=1', `${top}/LICENSE`], {
      shell: false,
    });
    renameSync(join(dest, 'LICENSE'), join(dest, 'licenses', 'node-LICENSE.txt'));
  }
}

/** Remove every directory/file below `dir` for which `shouldRemove(name, fullPath, isDir)` is true. */
function prune(dir, shouldRemove) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (shouldRemove(entry.name, full, entry.isDirectory())) {
      rmSync(full, { recursive: true, force: true });
    } else if (entry.isDirectory()) {
      prune(full, shouldRemove);
    }
  }
}

const JUNK_DIRS = new Set(['test', 'tests', '__tests__', 'docs', 'example', 'examples', '.github']);

/** Prune rule for the app: tests, docs, source maps, type declarations, changelogs. */
function junkRule(appDir) {
  // Our own compiled code keeps every directory; only maps and declarations go.
  const own = [join(appDir, 'dist') + sep, join(appDir, 'node_modules', '@beacon') + sep];
  return (name, full, isDir) => {
    if (isDir) return JUNK_DIRS.has(name) && !own.some((p) => `${full}${sep}`.startsWith(p));
    return (
      /\.(map|md|markdown|tsbuildinfo)$/i.test(name) ||
      /\.d\.[cm]?ts$/.test(name) ||
      /^(changelog|history|authors|contributors)(\.(txt|rst))?$/i.test(name)
    );
  };
}

/** Walk up from every .node file to check the PE header says x86-64 (win) -- cheap sanity check. */
function assertPe64(file) {
  const b = readFileSync(file);
  const pe = b.readUInt32LE(0x3c);
  const ok = b.toString('latin1', 0, 2) === 'MZ' && b.toString('latin1', pe, pe + 4) === 'PE\0\0';
  const machine = b.readUInt16LE(pe + 4);
  const magic = b.readUInt16LE(pe + 24);
  if (!ok || machine !== 0x8664 || magic !== 0x20b) {
    throw new Error(`${file} is not a PE32+ x86-64 image`);
  }
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else out.push({ full, rel: relative(base, full).split(sep).join('/') });
  }
  return out;
}

/** Download the target's argon2 binary package from npm, verified against pnpm-lock.yaml. */
async function installArgon2Binary(appDir) {
  const pkgName = target.argon2;
  const argonJson = JSON.parse(
    readFileSync(join(appDir, 'node_modules', '@node-rs', 'argon2', 'package.json'), 'utf8'),
  );
  const ver = argonJson.optionalDependencies?.[pkgName];
  if (!ver) throw new Error(`${pkgName} is not an optional dependency of @node-rs/argon2`);
  const lock = readFileSync(join(ROOT, 'pnpm-lock.yaml'), 'utf8');
  const m = new RegExp(
    `'${pkgName}@${ver.replace(/\./g, '\\.')}':\\s*\\n\\s*resolution: \\{integrity: (sha512-[A-Za-z0-9+/=]+)\\}`,
  ).exec(lock);
  if (!m) throw new Error(`no integrity for ${pkgName}@${ver} in pnpm-lock.yaml`);
  const [, integrity] = m;
  const short = pkgName.split('/')[1];
  const file = join(CACHE, `${short}-${ver}.tgz`);
  await download(`https://registry.npmjs.org/${pkgName}/-/${short}-${ver}.tgz`, file);
  const actual = `sha512-${createHash('sha512').update(readFileSync(file)).digest('base64')}`;
  if (actual !== integrity) {
    rmSync(file, { force: true });
    throw new Error(`integrity mismatch for ${pkgName}@${ver}`);
  }
  log(`verified ${pkgName}@${ver} against pnpm-lock.yaml`);
  const dest = join(appDir, 'node_modules', ...pkgName.split('/'));
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  run('tar', ['-xzf', file, '-C', dest, '--strip-components=1'], { shell: false });
}

function pruneNativeModules(appDir) {
  const nm = join(appDir, 'node_modules');
  // argon2: drop every platform binary pnpm installed for the BUILD machine.
  for (const d of readdirSync(join(nm, '@node-rs'))) {
    if (d.startsWith('argon2-')) rmSync(join(nm, '@node-rs', d), { recursive: true, force: true });
  }
  // better-sqlite3: lib + the one prebuild. No C sources (27 MB), no other platforms.
  const sqlite = join(nm, 'better-sqlite3');
  for (const d of ['deps', 'src', 'node_modules', 'binding.gyp']) {
    rmSync(join(sqlite, d), { recursive: true, force: true });
  }
  for (const f of readdirSync(join(sqlite, 'prebuilds'))) {
    if (f !== target.sqlite) rmSync(join(sqlite, 'prebuilds', f), { force: true });
  }
  // @julusian/midi: only this platform's prebuild directory.
  const midi = join(nm, '@julusian', 'midi');
  for (const d of ['vendor', 'src-cpp', 'binding.gyp', 'node_modules']) {
    rmSync(join(midi, d), { recursive: true, force: true });
  }
  for (const f of readdirSync(join(midi, 'prebuilds'))) {
    if (f !== target.midi) rmSync(join(midi, 'prebuilds', f), { recursive: true, force: true });
  }
  // serialport bindings: only this platform's prebuild directory.
  const serial = join(nm, '@serialport', 'bindings-cpp');
  for (const d of ['src', 'binding.gyp']) rmSync(join(serial, d), { recursive: true, force: true });
  for (const f of readdirSync(join(serial, 'prebuilds'))) {
    if (f !== target.serial) rmSync(join(serial, 'prebuilds', f), { recursive: true, force: true });
  }
}

async function main() {
  log(`version ${version}, Node ${NODE_VERSION}`);
  if (!args['skip-build']) {
    log('pnpm build');
    run('pnpm', ['build']);
  }
  for (const needed of [
    join(ROOT, 'apps', 'server', 'dist', 'main.js'),
    join(ROOT, 'apps', 'web', 'dist', 'index.html'),
  ]) {
    if (!existsSync(needed)) throw new Error(`${needed} is missing: run pnpm build first`);
  }

  const nodeArchive = await fetchNode();

  const stageRoot = join(CACHE, 'stage', args.target);
  const stage = join(stageRoot, packageName);
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });

  // 1. The server and its production dependencies, hoisted into a plain (symlink-free)
  //    node_modules so it can be zipped and moved between machines.
  const appDir = join(stage, 'app');
  log('pnpm deploy --prod (server + workspace packages)');
  run('pnpm', [
    '--filter',
    '@beacon/server',
    '--config.node-linker=hoisted',
    'deploy',
    '--prod',
    appDir,
  ]);

  // 2. This target's native binaries.
  pruneNativeModules(appDir);
  await installArgon2Binary(appDir);

  // 3. Trim what the running app never reads.
  for (const f of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'README.md']) {
    rmSync(join(appDir, f), { force: true });
  }
  rmSync(join(appDir, 'node_modules', 'node-addon-api'), { recursive: true, force: true }); // build-time only
  rmSync(join(appDir, 'node_modules', '.bin'), { recursive: true, force: true });
  rmSync(join(appDir, 'node_modules', '.pnpm'), { recursive: true, force: true });
  rmSync(join(appDir, 'node_modules', '.modules.yaml'), { force: true });
  rmSync(join(appDir, 'node_modules', '.pnpm-workspace-state-v1.json'), { force: true });
  prune(appDir, junkRule(appDir));
  writeFileSync(
    join(appDir, 'package.json'),
    `${JSON.stringify({ name: 'beacon-app', version: fullVersion, private: true, type: 'module', license: 'GPL-3.0-only' }, null, 2)}\n`,
  );
  cpSync(join(PKG, 'app-main.js'), join(appDir, 'main.js'));

  // 4. The web UI (no source maps) and, when it has been built, the fixture library.
  const webDir = join(stage, 'web');
  cpSync(join(ROOT, 'apps', 'web', 'dist'), webDir, { recursive: true });
  prune(webDir, (name, _f, isDir) => !isDir && name.endsWith('.map'));
  // The library is a git-ignored build artifact (the pinned Open Fixture Library snapshot,
  // converted); generate it on first use unless --no-library is given.
  const libraryDir = join(ROOT, 'packages', 'fixtures', 'library');
  const libraryIndex = join(libraryDir, 'ofl', 'index.json');
  if (!existsSync(libraryIndex) && !args['no-library']) {
    log('building the fixture library (Open Fixture Library, pinned snapshot)');
    run('pnpm', ['--filter', '@beacon/fixtures', 'library:update-ofl']);
  }
  if (existsSync(libraryIndex) && !args['no-library']) {
    cpSync(libraryDir, join(stage, 'library'), { recursive: true });
    log('included the bundled fixture library');
  } else {
    log('NOTE: no bundled fixture library (--no-library)');
  }

  // 5. Runtime, licenses, launchers and docs.
  installNode(nodeArchive, stage);
  cpSync(join(ROOT, 'LICENSE'), join(stage, 'LICENSE'));
  writeFileSync(join(stage, 'version.txt'), `${version}\n`);
  if (isWin) {
    const win = join(PKG, 'windows');
    for (const f of readdirSync(win)) {
      const src = join(win, f);
      if (/\.(ps1|cmd|vbs)$/i.test(f)) {
        const text = readFileSync(src, 'utf8');
        // eslint-disable-next-line no-control-regex
        if (/[^\x00-\x7f]/.test(text))
          throw new Error(`${f} must be ASCII (Windows PowerShell 5.1)`);
        writeFileSync(join(stage, f), text.replace(/\r?\n/g, '\r\n'));
      } else {
        cpSync(src, join(stage, f));
      }
    }
    const guide = readFileSync(join(ROOT, 'docs', 'INSTALL-WINDOWS.md'), 'utf8');
    writeFileSync(join(stage, 'INSTALL-WINDOWS.txt'), guide.replace(/\r?\n/g, '\r\n'));
  }

  // 6. Checks that need no Windows machine.
  if (isWin) {
    for (const f of walkFiles(stage)) {
      if (f.rel.endsWith('.node') || f.rel === 'node.exe') assertPe64(f.full);
    }
    log('all .node files and node.exe are PE32+ x86-64');
  }
  run(process.execPath, [join(PKG, 'verify-native.mjs'), appDir, target.platform, 'x64'], {
    shell: false,
  });

  // 7. Write the archive.
  mkdirSync(OUT_DIR, { recursive: true });
  const files = walkFiles(stage);
  let outFile;
  if (isWin) {
    outFile = join(OUT_DIR, `${packageName}.zip`);
    rmSync(outFile, { force: true });
    const zip = new ZipWriter(outFile);
    for (const f of files) await zip.add(`${packageName}/${f.rel}`, readFileSync(f.full));
    const n = await zip.finish();
    log(`wrote ${n} files`);
  } else {
    outFile = join(OUT_DIR, `${packageName}.tar.gz`);
    rmSync(outFile, { force: true });
    run('tar', ['-czf', outFile, '-C', stageRoot, packageName], { shell: false });
  }
  const mb = (statSync(outFile).size / 1048576).toFixed(1);
  const unpacked = files.reduce((n, f) => n + statSync(f.full).size, 0);
  log(`${outFile}`);
  log(`archive ${mb} MiB, ${files.length} files, ${(unpacked / 1048576).toFixed(1)} MiB unpacked`);
  log(`sha256 ${sha256(readFileSync(outFile))}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
