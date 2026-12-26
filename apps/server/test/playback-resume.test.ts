import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CueRecord, CuelistRecord, PlaybackState } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { api, disposeAll, makeServer, makeTempDir, v1 } from './helpers.js';
import type { TestServer } from './helpers.js';
import { harness } from './rig-helpers.js';
import { sleep } from './ws-helpers.js';

afterEach(disposeAll);

const NOW = 1_800_000_000_000;

/**
 * A service in progress on `dataDir`: Main on its second cue at 60%, Other idle, an auto-play list
 * that was released, Grand Master at 80%. `crash` ends it without a clean stop.
 */
async function service() {
  const dataDir = makeTempDir();
  const file = join(dataDir, 'playback.resume.json');
  const h = await harness({ server: { dataDir } });
  const list = async (name: string, extra: object = {}) => {
    const created = await h.ok<CuelistRecord>('cuelist.create', { name, ...extra });
    const cues: CueRecord[] = [];
    for (let n = 0; n < 3; n++) {
      cues.push(await h.ok<CueRecord>('cue.create', { cuelistId: created.id }));
    }
    return { id: created.id, cues };
  };
  const main = await list('Main');
  const other = await list('Other');
  const auto = await list('Auto', { autoPlay: true });
  await h.ok('cuelist.go', { cuelistId: main.id });
  await h.ok('cuelist.go', { cuelistId: main.id });
  // It may have started with the show; released, it must stay off.
  await h.ok('cuelist.release', { cuelistId: auto.id });
  await h.ok('cuelist.setMaster', { cuelistId: main.id, level: 0.6 });
  await h.ok('master.grand.set', { level: 0.8 });
  await sleep(200);
  const crash = async (): Promise<void> => {
    copyFileSync(file, `${file}.kept`);
    await h.server.dispose();
    copyFileSync(`${file}.kept`, file);
  };
  return { h, dataDir, file, main, other, auto, crash };
}

const calls = (server: TestServer) =>
  (server.services.engine as FakeEngine).playbackCalls.filter((c) =>
    /^(go|restore|pause):/.test(c),
  );

async function restart(dataDir: string, now = NOW): Promise<TestServer> {
  const server = await makeServer({ dataDir, now: () => now });
  await sleep(200);
  return server;
}

describe('after the server stopped', () => {
  it('unexpectedly: running cues, masters and blackout come back, without auto play', async () => {
    const s = await service();
    await s.h.ok('master.blackout.toggle', { on: true });
    await sleep(200);
    await s.crash();
    const server = await restart(s.dataDir, NOW + 60_000);
    expect(calls(server)).toEqual([`restore:${s.main.id}:${s.main.cues[1]?.id}`]);
    const state = (
      await api<PlaybackState>(server, 'GET', v1('/playback'), { cookie: s.h.admin.cookie })
    ).body;
    expect(state).toMatchObject({ grandMaster: 0.8, blackout: true });
    const main = state.cuelists.find((list) => list.cuelistId === s.main.id);
    expect(main).toMatchObject({ activeCueId: s.main.cues[1]?.id, master: 0.6 });
    expect(state.cuelists.filter((list) => list.activeCueId !== null)).toHaveLength(1);
  });

  it('keeps a paused cuelist paused', async () => {
    const s = await service();
    await s.h.ok('cuelist.pause', { cuelistId: s.main.id });
    await sleep(200);
    await s.crash();
    const server = await restart(s.dataDir);
    expect(calls(server)).toEqual([
      `restore:${s.main.id}:${s.main.cues[1]?.id}`,
      `pause:${s.main.id}:true`,
    ]);
  });

  it('cleanly: nothing is kept and auto play runs', async () => {
    const s = await service();
    expect(existsSync(s.file)).toBe(true);
    await s.h.server.dispose();
    expect(existsSync(s.file)).toBe(false);
    const server = await restart(s.dataDir);
    expect(calls(server)).toEqual([`go:${s.auto.id}`]);
  });

  it('long ago, or again right after coming back, or with a damaged file: starts fresh', async () => {
    const s = await service();
    await s.crash();
    const kept = JSON.parse(readFileSync(s.file, 'utf8')) as object;
    const fresh = [`go:${s.auto.id}`];

    let server = await restart(s.dataDir, NOW + 16 * 60_000);
    expect(calls(server)).toEqual(fresh);
    await server.dispose();

    writeFileSync(s.file, JSON.stringify({ ...kept, resumedAt: NOW - 20_000 }));
    server = await restart(s.dataDir);
    expect(calls(server)).toEqual(fresh);
    await server.dispose();

    writeFileSync(s.file, JSON.stringify({ ...kept, resumedAt: NOW - 120_000 }));
    server = await restart(s.dataDir);
    expect(calls(server)[0]).toMatch(/^restore:/);
    await server.dispose();

    writeFileSync(s.file, '{"showId":');
    server = await restart(s.dataDir);
    expect(calls(server)).toEqual(fresh);
  });
});
