import type { CueRecord, CuelistRecord, PlaybackState } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { createToken, disposeAll } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { closeSockets, sleep } from './ws-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

interface Transport {
  cuelistId: string;
  activeCueId: string | null;
  activeCueNumber: string | null;
  paused?: boolean;
}

const fake = (h: Harness) => h.server.services.engine as FakeEngine;
const settle = () => sleep(30);
const stateOf = async (h: Harness, cuelistId: string) =>
  (await h.get<PlaybackState>('/playback')).body.cuelists.find((l) => l.cuelistId === cuelistId);

/** A cuelist with three cues. */
async function threeCues(h: Harness, extra: Record<string, unknown> = {}) {
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Worship', ...extra });
  for (let n = 1; n <= 3; n++) {
    await h.ok<CueRecord>('cue.create', { cuelistId: list.id });
  }
  return list;
}

describe('cuelist.pause', () => {
  it('pauses and resumes, reports it in /playback and answers with the state', async () => {
    const h = await harness();
    const list = await threeCues(h);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await settle();
    expect((await stateOf(h, list.id))?.paused).toBe(false);

    const paused = await h.ok<Transport>('cuelist.pause', { cuelistId: list.id });
    expect(paused).toMatchObject({ cuelistId: list.id, activeCueNumber: '1', paused: true });
    await settle();
    expect((await stateOf(h, list.id))?.paused).toBe(true);
    expect(fake(h).playbackCalls).toContain(`pause:${list.id}`);

    // Omitted `paused` toggles; explicit values are idempotent.
    const resumed = await h.ok<Transport>('cuelist.pause', { cuelistId: list.id });
    expect(resumed.paused).toBe(false);
    expect(
      (await h.ok<Transport>('cuelist.pause', { cuelistId: list.id, paused: true })).paused,
    ).toBe(true);
    expect(
      (await h.ok<Transport>('cuelist.pause', { cuelistId: list.id, paused: true })).paused,
    ).toBe(true);
    expect(
      (await h.ok<Transport>('cuelist.pause', { cuelistId: list.id, paused: false })).paused,
    ).toBe(false);
  });

  it('GO on a paused cuelist resumes it and stays on the cue', async () => {
    const h = await harness();
    const list = await threeCues(h);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await h.ok('cuelist.pause', { cuelistId: list.id });
    await settle();
    const go = await h.ok<Transport>('cuelist.go', { cuelistId: list.id });
    expect(go.activeCueNumber).toBe('1');
    await settle();
    expect(await stateOf(h, list.id)).toMatchObject({ paused: false, activeCueNumber: '1' });
    // The next GO advances.
    expect((await h.ok<Transport>('cuelist.go', { cuelistId: list.id })).activeCueNumber).toBe('2');
  });

  it('is a playback command: needs playback.run, is blocked by Show Lock like GO, not undoable', async () => {
    const h = await harness();
    const list = await threeCues(h);
    await h.ok('cuelist.go', { cuelistId: list.id });
    const operator = await h.run('cuelist.pause', { cuelistId: list.id }, h.operator);
    expect(operator.status).toBe(200);
    const row = h.server.services.system.audit.query({ command: 'cuelist.pause' })[0];
    expect(row).toMatchObject({ ok: true, undoable: false });
    const viewer = await createToken(h.server, h.admin.cookie, { permissions: ['show.view'] });
    expect(
      (await h.run('cuelist.pause', { cuelistId: list.id }, { token: viewer.secret })).status,
    ).toBe(403);
    await h.ok('show.lock');
    const token = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    expect(
      (await h.run('cuelist.pause', { cuelistId: list.id }, { token: token.secret })).status,
    ).toBe(423);
  });

  it('answers NOT_FOUND for a cuelist that does not exist', async () => {
    const h = await harness();
    const res = await h.run('cuelist.pause', { cuelistId: crypto.randomUUID() });
    expect(res.status).toBe(404);
  });
});

describe('Back on the first cue', () => {
  const backFrom = async (h: Harness, listId: string) => {
    await h.ok('cuelist.release', { cuelistId: listId });
    await settle();
    await h.ok('cuelist.go', { cuelistId: listId });
    await settle();
    const out = await h.ok<Transport>('cuelist.back', { cuelistId: listId });
    await settle();
    return out;
  };

  it('stays by default (today), goes to the last cue when the cuelist wraps', async () => {
    const h = await harness();
    const stay = await threeCues(h);
    expect((await backFrom(h, stay.id)).activeCueNumber).toBe('1');
    const wrap = await h.ok<CuelistRecord>('cuelist.create', { name: 'Wrap', wrap: true });
    for (let n = 1; n <= 3; n++) await h.ok('cue.create', { cuelistId: wrap.id });
    expect((await backFrom(h, wrap.id)).activeCueNumber).toBe('3');
  });

  it('the cuelist can release, or go to the last cue', async () => {
    const h = await harness();
    const release = await threeCues(h, { backFromFirst: 'release' });
    const out = await backFrom(h, release.id);
    expect(out.activeCueNumber).toBeNull();
    expect((await stateOf(h, release.id))?.activeCueNumber).toBeNull();
    const last = await h.ok<CuelistRecord>('cuelist.create', { name: 'Last', number: 7 });
    for (let n = 1; n <= 3; n++) await h.ok('cue.create', { cuelistId: last.id });
    await h.ok('cuelist.update', { cuelistId: last.id, backFromFirst: 'last' });
    expect((await backFrom(h, last.id)).activeCueNumber).toBe('3');
  });

  it('"default" follows the general setting, which takes effect at once', async () => {
    const h = await harness();
    const list = await threeCues(h);
    expect(list.backFromFirst).toBe('default');
    expect((await h.get<Record<string, unknown>>('/settings')).body['playback.backFromFirst']).toBe(
      'stay',
    );
    await h.ok('settings.update', { 'playback.backFromFirst': 'release' });
    expect((await backFrom(h, list.id)).activeCueNumber).toBeNull();
    await h.ok('settings.update', { 'playback.backFromFirst': 'last' });
    expect((await backFrom(h, list.id)).activeCueNumber).toBe('3');
    // An explicit choice on the cuelist beats the general one.
    await h.ok('cuelist.update', { cuelistId: list.id, backFromFirst: 'stay' });
    expect((await backFrom(h, list.id)).activeCueNumber).toBe('1');
    // The compiled program carries both.
    const program = h.server.services.program.ensureFresh()?.program;
    expect(program?.settings.backFromFirst).toBe('last');
    expect(program?.cuelists.find((l) => l.id === list.id)?.backFromFirst).toBe('stay');
  });

  it('is stored with the cuelist, validated, and cuelist.update is undoable', async () => {
    const h = await harness();
    const list = await threeCues(h);
    expect(
      (await h.run('cuelist.update', { cuelistId: list.id, backFromFirst: 'sideways' })).status,
    ).toBe(400);
    const updated = await h.ok<CuelistRecord>('cuelist.update', {
      cuelistId: list.id,
      backFromFirst: 'release',
    });
    expect(updated.backFromFirst).toBe('release');
    const read = (await h.get<{ backFromFirst: string }>(`/cuelists/${list.id}`)).body;
    expect(read.backFromFirst).toBe('release');
    await h.ok('undo');
    const after = (await h.get<{ backFromFirst: string }>(`/cuelists/${list.id}`)).body;
    expect(after.backFromFirst).toBe('default');
    // A duplicate keeps it.
    await h.ok('cuelist.update', { cuelistId: list.id, backFromFirst: 'last' });
    const copy = await h.ok<CuelistRecord>('cuelist.duplicate', { cuelistId: list.id });
    expect(copy.backFromFirst).toBe('last');
  });
});
