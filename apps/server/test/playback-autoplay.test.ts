import type { CueRecord, CuelistRecord } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { createShow, disposeAll } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { closeSockets, sleep } from './ws-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

const fake = (h: Harness) => h.server.services.engine as FakeEngine;

async function list(h: Harness, name: string, extra: Record<string, unknown> = {}, cues = 2) {
  const created = await h.ok<CuelistRecord>('cuelist.create', { name, ...extra });
  for (let n = 0; n < cues; n++) await h.ok<CueRecord>('cue.create', { cuelistId: created.id });
  return created;
}

describe('cuelist auto play', () => {
  it('is off by default and can be switched on with cuelist.update', async () => {
    const h = await harness();
    const created = await h.ok<CuelistRecord>('cuelist.create', { name: 'A' });
    expect(created.autoPlay).toBe(false);
    const updated = await h.ok<CuelistRecord>('cuelist.update', {
      cuelistId: created.id,
      autoPlay: true,
    });
    expect(updated.autoPlay).toBe(true);
  });

  it('runs GO on the auto-play cuelists when a show opens, once per open', async () => {
    const h = await harness();
    // The harness show is opened and compiled (empty) before the cuelists are made.
    await sleep(150);
    const auto = await list(h, 'Auto', { autoPlay: true });
    const manual = await list(h, 'Manual');
    const empty = await list(h, 'Empty', { autoPlay: true }, 0);
    // Editing the show recompiles it, which must not start anything.
    await h.ok('cuelist.update', { cuelistId: manual.id, priority: 3 });
    await sleep(150);
    expect(fake(h).playbackCalls.filter((c) => c.startsWith('go:'))).toEqual([]);

    const other = await createShow(h.server, h.admin.cookie, h.venue.id);
    await h.ok('show.open', { showId: other.id });
    await sleep(150);
    fake(h).playbackCalls.length = 0;
    await h.ok('show.open', { showId: h.show.id });
    await sleep(150);
    const goes = fake(h).playbackCalls.filter((c) => c.startsWith('go:'));
    expect(goes).toEqual([`go:${auto.id}`]);
    expect(goes).not.toContain(`go:${manual.id}`);
    expect(goes).not.toContain(`go:${empty.id}`);

    await h.ok('cuelist.update', { cuelistId: manual.id, priority: 4 });
    await sleep(150);
    expect(fake(h).playbackCalls.filter((c) => c.startsWith('go:'))).toEqual(goes);
  });
});
