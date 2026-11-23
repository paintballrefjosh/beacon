#!/usr/bin/env node
// Set one version on every package in the repository (root, apps, packages, integrations, bench).
// The server reports it (/api/v1/health, About, OpenAPI, MCP) and the installer zip is named by it.
//
//   pnpm version:set 0.0.1
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('usage: pnpm version:set <major.minor.patch>');
  process.exit(2);
}

const files = [join(root, 'package.json')];
for (const dir of ['apps', 'packages', 'integrations']) {
  for (const name of readdirSync(join(root, dir))) {
    const file = join(root, dir, name, 'package.json');
    if (existsSync(file)) files.push(file);
  }
}
files.push(join(root, 'bench', 'package.json'));

for (const file of files) {
  if (!existsSync(file)) continue;
  const text = readFileSync(file, 'utf8');
  const next = text.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);
  if (next !== text) writeFileSync(file, next);
  console.log(`${file.slice(root.length + 1)} -> ${version}`);
}
