import type { CueRecord, CuelistPlaybackState, CuelistRecord } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { api, createToken, disposeAll, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';

afterEach(disposeAll);

type Method = Parameters<typeof api>[1];

/** A show with cuelist 5 (cues 1, 2 and 2.5), used through an API token of `role`. */
async function setup(role: 'operator' | 'programmer' = 'operator') {
  const h = await harness();
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Worship', number: 5 });
  const cues: CueRecord[] = [];
  for (const number of ['1', '2', '2.5']) {
    cues.push(await h.ok<CueRecord>('cue.create', { cuelistId: list.id, number }));
  }
  const { secret } = await createToken(h.server, h.admin.cookie, { role });
  const call = async <T = Record<string, unknown>>(method: Method, path: string, body?: unknown) =>
    api<T>(h.server, method, v1(path), { token: secret, body });
  const playing = async () =>
    (await call<CuelistPlaybackState>('GET', '/cuelists/5/playback')).body;
  return { h, list, cues, call, playing };
}

describe('playing cuelists over the API', () => {
  it('go, back, pause, resume and release, by number and by id', async () => {
    const { h, list, cues, call, playing } = await setup();
    expect((await playing()).activeCueId).toBeNull();

    const go = await call('POST', '/cuelists/5/go');
    expect(go.status).toBe(200);
    expect(go.body).toEqual({
      cuelistId: list.id,
      activeCueId: cues[0]?.id,
      activeCueNumber: '1',
    });
    expect((await call('POST', `/cuelists/${list.id}/go`)).body['activeCueNumber']).toBe('2');
    expect((await call('POST', '/cuelists/5/back')).body['activeCueNumber']).toBe('1');

    // Sent twice, neither flips back.
    for (let n = 0; n < 2; n++) {
      expect((await call('POST', '/cuelists/5/pause')).body['paused']).toBe(true);
    }
    expect((await playing()).paused).toBe(true);
    for (let n = 0; n < 2; n++) {
      expect((await call('POST', '/cuelists/5/resume')).body['paused']).toBe(false);
    }

    expect((await call('POST', '/cuelists/5/release', { releaseTimeSec: 0 })).status).toBe(200);
    expect((await playing()).activeCueId).toBeNull();
    await call('POST', '/cuelists/5/go');
    expect((await call('POST', '/cuelists/5/release')).status).toBe(200);
    expect((h.server.services.engine as FakeEngine).playbackCalls).toContain(`release:${list.id}`);
  });

  it('plays one cue, sets the master and releases everything', async () => {
    const { list, cues, call, playing } = await setup();
    expect((await call('POST', '/cuelists/5/cues/2.5/go')).body['activeCueId']).toBe(cues[2]?.id);
    const byId = await call('POST', `/cuelists/${list.id}/cues/${cues[1]?.id}/go`);
    expect(byId.body['activeCueNumber']).toBe('2');
    expect((await call('PUT', '/cuelists/5/master', { level: 0.5 })).body['level']).toBe(0.5);
    expect((await call('PUT', '/cuelists/5/master', { level: 2 })).status).toBe(400);
    expect((await call('POST', '/playback/release-all')).body).toEqual({ released: 1 });
    expect((await playing()).activeCueId).toBeNull();
  });

  it('plays nothing for a request that comes after its time', async () => {
    const { h, cues, call, playing } = await setup();
    const { now } = h.clock;
    expect((await call('POST', `/cuelists/5/go?expiresAt=${now}`)).status).toBe(200);
    for (const path of ['go', 'back', 'pause', 'resume', 'release', 'cues/2/go']) {
      const late = await call('POST', `/cuelists/5/${path}?expiresAt=${now - 1}`);
      expect(late.status, path).toBe(409);
      expect(late.body['error']).toMatchObject({
        code: 'CONFLICT',
        details: { expiresAt: now - 1, now },
      });
    }
    expect((await playing()).activeCueId).toBe(cues[0]?.id);
    expect((await call('POST', '/cuelists/5/go?expiresAt=soon')).status).toBe(400);
  });

  it('lists only what is needed to choose a cue', async () => {
    const { list, cues, call } = await setup();
    const read = async (query: string) =>
      (await call<object[]>('GET', `/cuelists?${query}`)).body[0]; // then the house lights
    expect(await read('include=cues&fields=id,number,name')).toEqual({
      id: list.id,
      number: 5,
      name: 'Worship',
      cues: cues.map(({ id, number, name }) => ({ id, number, name })),
    });
    expect(await read('fields=name')).toEqual({ name: 'Worship' });
    expect((await call('GET', '/cuelists?fields=values')).status).toBe(400);
  });

  it('refuses what is not there or not allowed', async () => {
    const { h, call } = await setup();
    for (const path of ['/cuelists/9/go', '/cuelists/5/cues/7/go']) {
      expect((await call('POST', path)).status, path).toBe(404);
    }
    expect((await call('POST', '/cuelists/worship/go')).status).toBe(400);
    expect((await call('PATCH', '/cuelists/5', { name: 'X' })).status).toBe(403);
    expect((await api(h.server, 'POST', v1('/cuelists/5/go'))).status).toBe(401);
    const reader = await createToken(h.server, h.admin.cookie, { permissions: ['show.view'] });
    expect(
      (await api(h.server, 'POST', v1('/cuelists/5/go'), { token: reader.secret })).status,
    ).toBe(403);
  });

  it('keeps playing while Show Lock is on, but does not edit', async () => {
    const { h, call } = await setup('programmer');
    await h.ok('show.lock');
    for (const action of ['go', 'cues/2/go', 'pause', 'resume', 'back', 'release']) {
      expect((await call('POST', `/cuelists/5/${action}`)).status, action).toBe(200);
    }
    expect((await call('PUT', '/cuelists/5/master', { level: 0.5 })).status).toBe(200);
    expect((await call('POST', '/playback/release-all')).status).toBe(200);
    expect((await call('PATCH', '/cuelists/5', { name: 'X' })).status).toBe(423);
    expect((await call('POST', '/cuelists/5/cues', {})).status).toBe(423);
    expect((await call('PATCH', '/cuelists/5/cues/2', { name: 'X' })).status).toBe(423);
    expect((await call('DELETE', '/cuelists/5/cues/2')).status).toBe(423);
  });
});

describe('editing cuelists and cues over the API', () => {
  it('lists, adds, changes and deletes by number', async () => {
    const { list, cues, call } = await setup('programmer');
    expect((await call<CuelistRecord>('GET', '/cuelists/5')).body.id).toBe(list.id);
    expect((await call<CueRecord[]>('GET', '/cuelists/5/cues')).body).toHaveLength(3);
    // 2.50 and 2.5 are the same cue.
    expect((await call<CueRecord>('GET', '/cuelists/5/cues/2.50')).body.id).toBe(cues[2]?.id);
    expect((await call('GET', '/cuelists/5/cues/2.5/state')).status).toBe(200);

    const added = await call<CueRecord>('POST', '/cuelists/5/cues', { number: '3', name: 'End' });
    expect(added.status).toBe(201);
    const renamed = await call<CueRecord>('PATCH', '/cuelists/5/cues/3', { name: 'Outro' });
    expect(renamed.body).toMatchObject({ id: added.body.id, name: 'Outro' });
    expect((await call('DELETE', '/cuelists/5/cues/3')).status).toBe(200);
    expect((await call('GET', '/cuelists/5/cues/3')).status).toBe(404);

    expect((await call<CuelistRecord>('PATCH', '/cuelists/5', { name: 'Set' })).body.name).toBe(
      'Set',
    );
    const copy = await call<CuelistRecord>('POST', '/cuelists/5/duplicate', { number: 6 });
    expect(copy.status).toBe(201);
    // A cue is only found in its own cuelist.
    expect((await call('GET', `/cuelists/6/cues/${cues[0]?.id}`)).status).toBe(404);
    expect((await call('DELETE', '/cuelists/6')).status).toBe(200);
    expect((await call('GET', '/cuelists/6')).status).toBe(404);
  });
});
