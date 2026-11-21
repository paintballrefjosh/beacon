import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import {
  RUN_FILE,
  RunControl,
  STOP_FILE,
  localUrl,
  readRunInfo,
} from '../src/system/run-control.js';
import { disposeAll, makeTempDir } from './helpers.js';

afterEach(disposeAll);

const POLL = 20;

async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('localUrl', () => {
  it('turns wildcard binds into loopback and brackets IPv6', () => {
    expect(localUrl('127.0.0.1', 8080)).toBe('http://127.0.0.1:8080');
    expect(localUrl('0.0.0.0', 9000)).toBe('http://127.0.0.1:9000');
    expect(localUrl('::', 9000)).toBe('http://127.0.0.1:9000');
    expect(localUrl('::1', 9000)).toBe('http://[::1]:9000');
  });
});

describe('RunControl', () => {
  it('publishes the run file and removes it on stop', () => {
    const dataDir = makeTempDir();
    const control = new RunControl({ dataDir, pid: process.pid, onStopRequested: () => {} });
    expect(readRunInfo(dataDir)).toBeNull();
    control.start('127.0.0.1', 8123);
    const info = readRunInfo(dataDir);
    expect(info).toMatchObject({ pid: process.pid, host: '127.0.0.1', port: 8123 });
    expect(info?.url).toBe('http://127.0.0.1:8123');
    control.stop();
    expect(existsSync(join(dataDir, RUN_FILE))).toBe(false);
  });

  it('does not remove a run file that belongs to another process', () => {
    const dataDir = makeTempDir();
    const control = new RunControl({ dataDir, pid: 111, onStopRequested: () => {} });
    control.start('127.0.0.1', 1);
    writeFileSync(
      join(dataDir, RUN_FILE),
      JSON.stringify({ pid: 222, host: 'h', port: 2, url: 'u', startedAt: 's' }),
    );
    control.stop();
    expect(readRunInfo(dataDir)?.pid).toBe(222);
  });

  it('ignores a stop file left over from before start', async () => {
    const dataDir = makeTempDir();
    writeFileSync(join(dataDir, STOP_FILE), '');
    const onStop = vi.fn();
    const control = new RunControl({ dataDir, pollMs: POLL, onStopRequested: onStop });
    control.start('127.0.0.1', 1);
    expect(existsSync(join(dataDir, STOP_FILE))).toBe(false);
    await new Promise((r) => setTimeout(r, POLL * 5));
    expect(onStop).not.toHaveBeenCalled();
    control.stop();
  });

  it('calls onStopRequested once and consumes the stop file', async () => {
    const dataDir = makeTempDir();
    const onStop = vi.fn();
    const control = new RunControl({ dataDir, pollMs: POLL, onStopRequested: onStop });
    control.start('127.0.0.1', 1);
    writeFileSync(join(dataDir, STOP_FILE), 'x');
    await until(() => onStop.mock.calls.length > 0);
    expect(existsSync(join(dataDir, STOP_FILE))).toBe(false);
    writeFileSync(join(dataDir, STOP_FILE), 'x');
    await new Promise((r) => setTimeout(r, POLL * 5));
    expect(onStop).toHaveBeenCalledTimes(1);
    control.stop();
  });

  it('stops watching after stop()', async () => {
    const dataDir = makeTempDir();
    const onStop = vi.fn();
    const control = new RunControl({ dataDir, pollMs: POLL, onStopRequested: onStop });
    control.start('127.0.0.1', 1);
    control.stop();
    writeFileSync(join(dataDir, STOP_FILE), 'x');
    await new Promise((r) => setTimeout(r, POLL * 5));
    expect(onStop).not.toHaveBeenCalled();
  });

  it('readRunInfo rejects garbage', () => {
    const dataDir = makeTempDir();
    writeFileSync(join(dataDir, RUN_FILE), 'not json');
    expect(readRunInfo(dataDir)).toBeNull();
    writeFileSync(join(dataDir, RUN_FILE), '{"pid":"x"}');
    expect(readRunInfo(dataDir)).toBeNull();
  });
});

describe('beacon-server serve stop request', () => {
  it('shuts down gracefully when the stop file appears and removes the run file', async () => {
    const dataDir = makeTempDir();
    const served = runCli(
      [
        'serve',
        '--data-dir',
        dataDir,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--log-level',
        'silent',
      ],
      {},
      { out: () => {}, err: () => {} },
    );
    await until(() => readRunInfo(dataDir) !== null, 15_000);
    const info = readRunInfo(dataDir);
    expect(info?.pid).toBe(process.pid);
    expect(info?.port).toBeGreaterThan(0);
    const health = await fetch(`${info?.url}/api/v1/health`);
    expect(health.status).toBe(200);
    writeFileSync(join(dataDir, STOP_FILE), '');
    await expect(served).resolves.toBe(0);
    expect(existsSync(join(dataDir, RUN_FILE))).toBe(false);
    expect(existsSync(join(dataDir, STOP_FILE))).toBe(false);
    // The port is released.
    await expect(fetch(`${info?.url}/api/v1/health`)).rejects.toThrow();
    expect(readFileSync(join(dataDir, 'system.sqlite')).length).toBeGreaterThan(0);
  });
});
