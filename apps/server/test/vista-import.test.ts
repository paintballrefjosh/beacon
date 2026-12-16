import type { Show, VistaFile, VistaImportResult, VistaReport } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, disposeAll, v1 } from './helpers.js';
import { harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { VISTA_PATCH, buildVistaShow } from './vista-helpers.js';

afterEach(disposeAll);

const upload = (h: Harness, bytes: Buffer, cookie = h.admin.cookie) =>
  api<VistaFile & { error?: { message: string } }>(h.server, 'POST', v1('/shows/vista'), {
    cookie,
    body: bytes,
    headers: { 'content-type': 'application/x-vista-show' },
  });

const choices = (extra: Record<string, unknown> = {}) => {
  const profile = rgbwPar();
  return {
    venueName: 'From Vista',
    showName: 'Sunday service',
    patch: VISTA_PATCH,
    types: [{ type: 'Par', profile, modeId: profile.modes[0]!.id }],
    ...extra,
  };
};

const post = <T>(h: Harness, path: string, body: unknown, cookie = h.admin.cookie) =>
  api<T & { error?: { message: string } }>(h.server, 'POST', v1(path), { cookie, body });

describe('Vista import', () => {
  it('says what a file holds and what would be left out', async () => {
    const h = await harness();
    const up = await upload(h, buildVistaShow());
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({
      fixtures: 3,
      groups: 1,
      cuelists: [{ name: 'Sunday', cues: 2, effects: 0 }],
    });

    const check = await post<VistaReport>(
      h,
      `/shows/vista/${up.body.source}/check`,
      choices({ types: [] }),
    );
    expect(check.status).toBe(200);
    expect(check.body).toMatchObject({
      types: [{ type: 'Par', fixtures: 2 }],
      leftOutFixtures: [3],
      problems: ['Choose a fixture profile and mode for "Par".'],
    });
  });

  it('adds a venue and show without opening it', async () => {
    const h = await harness();
    const { body: file } = await upload(h, buildVistaShow());
    const res = await post<VistaImportResult>(h, `/shows/vista/${file.source}/import`, choices());
    expect(res.status).toBe(201);
    expect(res.body.report).toMatchObject({ problems: [], cues: 2, groups: 1, skippedValues: 1 });
    expect((await h.get<{ currentShowId: string }>('/status')).body.currentShowId).toBe(h.show.id);
    expect(h.server.services.catalog.venues.require(res.body.venue.id).name).toBe('From Vista');

    await h.ok('show.open', { showId: res.body.show.id });
    expect((await h.get<unknown[]>('/fixtures')).body).toHaveLength(2);
    expect((await h.get<{ name: string }[]>('/groups')).body.map((g) => g.name)).toEqual(['Front']);
    const lists = (await h.get<{ name: string }[]>('/cuelists')).body;
    expect(lists.map((l) => l.name)).toEqual(['Sunday']);
  });

  it('adds nothing while there are problems', async () => {
    const h = await harness();
    const { body: file } = await upload(h, buildVistaShow());
    const venues = h.server.services.catalog.venues.list().length;
    for (const bad of [
      { venueName: h.venue.name },
      { patch: '1,1:1,Par,a\n2,1:2,Par,b\n' },
      { patch: '9,1:1,Par,a\n' },
      { cueNumbers: { Sunday: ['1'] } },
    ]) {
      const res = await post(h, `/shows/vista/${file.source}/import`, choices(bad));
      expect(res.status, JSON.stringify(bad)).toBe(409);
    }
    expect(h.server.services.catalog.venues.list()).toHaveLength(venues);
    expect((await h.get<Show[]>('/shows')).body).toHaveLength(1);
  });

  it('refuses other files, unknown uploads and users who may not manage shows', async () => {
    const h = await harness();
    const junk = await upload(h, Buffer.from('not a show'));
    expect(junk.status).toBe(400);
    expect(junk.body.error?.message).toContain('Vista show file');

    expect((await upload(h, buildVistaShow(), h.operator.cookie)).status).toBe(403);
    const { body: file } = await upload(h, buildVistaShow());
    for (const action of ['check', 'import']) {
      const denied = await post(
        h,
        `/shows/vista/${file.source}/${action}`,
        choices(),
        h.operator.cookie,
      );
      expect(denied.status).toBe(403);
    }
    const unknown = '01900000-0000-7000-8000-000000000000';
    expect((await post(h, `/shows/vista/${unknown}/check`, choices())).status).toBe(404);
  });
});
