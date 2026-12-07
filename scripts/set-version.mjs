#!/usr/bin/env node
// Set one version on every package in the repository (root, apps, packages, integrations, bench).
// The server reports it (/api/v1/health, About, OpenAPI, MCP) and the installer zip is named by it.
//
// Beacon versions have two numbers, major.minor (0.14, 0.15, 1.0). npm and pnpm need three in a
// package.json, so the files get major.minor.0; everything Beacon shows drops the ".0".
//
//   pnpm version:set 0.15
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const input = process.argv[2];
const match = input ? /^(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(input) : null;
if (!match) {
  console.error('usage: pnpm version:set <major.minor>   (two numbers, for example 0.15)');
  process.exit(2);
}
const version = `${match[1]}.${match[2]}.0${match[3] ?? ''}`;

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
  console.log(`${file.slice(root.length + 1)} -> ${input}`);
}
