#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runCli } from './cli.js';

function readVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = (JSON.parse(raw) as { version?: string }).version ?? '0.0';
    // Shown as major.minor: package.json's third number is always 0 (scripts/set-version.mjs).
    return version.replace(/^(\d+\.\d+)\.0(?=$|-)/, '$1');
  } catch {
    return '0.0';
  }
}

runCli(process.argv.slice(2), {
  stderr: process.stderr,
  stdout: process.stdout,
  env: process.env,
  version: readVersion(),
}).then(
  (code) => {
    process.exitCode = code;
    // Streams of a half-closed connection can keep the loop alive; the work is done.
    setTimeout(() => process.exit(code), 200).unref();
  },
  (error: unknown) => {
    process.stderr.write(`beacon-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
