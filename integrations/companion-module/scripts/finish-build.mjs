// `companion-module-build` writes `pkg/` and `<id>-<version>.tgz` next to package.json. Move them
// into `dist/` so every build artifact lives in one ignored folder (lint and format skip dist).
import { existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'dist', 'companion');
rmSync(out, { recursive: true, force: true });
if (existsSync(join(root, 'pkg'))) renameSync(join(root, 'pkg'), out);
for (const file of readdirSync(root)) {
  if (file.endsWith('.tgz')) renameSync(join(root, file), join(root, 'dist', file));
}
process.stdout.write(`Companion module folder: ${out}\n`);
