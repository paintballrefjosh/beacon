import type { CuelistWithCues } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeAll } from './helpers.js';
import { MockPco, sundayPlan } from './pco-mock.js';
import { harness } from './rig-helpers.js';

afterEach(disposeAll);

/**
 * M8 exit criterion, Planning Center part (SPEC §16): "Service cuelist scaffolded from PCO".
 * An Admin connects a token, a Programmer picks the upcoming plan (12 items: pre-service
 * countdown, headers, songs, media, a prayer, post-service playlist) and imports it into a new
 * cuelist over the API; the cuelist has the right cue names, notes, numbers and references.
 */
describe('M8 exit: service cuelist scaffolded from Planning Center', () => {
  it('imports a 12-item plan into a new cuelist', async () => {
    const mock = await new MockPco().start();
    mock.serviceTypes = [{ id: '1001', name: 'Sunday Morning', plans: [sundayPlan('5001')] }];
    const h = await harness({ server: { pco: { baseUrl: mock.url } } });

    await h.ok('pco.configure', { appId: mock.appId, secret: mock.secret });
    const types = (
      await h.get<{ id: string }[]>('/integrations/pco/service-types', h.programmer.cookie)
    ).body;
    const plans = (
      await h.get<{ id: string }[]>(
        `/integrations/pco/service-types/${types[0]?.id}/plans?future=true`,
        h.programmer.cookie,
      )
    ).body;
    expect(plans).toHaveLength(1);

    const imported = await h.run<{ cuelist: { id: string } }>(
      'pco.importPlan',
      {
        serviceTypeId: types[0]?.id,
        planId: plans[0]?.id,
        target: { newCuelist: { name: 'Sunday Service' } },
        options: { songKey: true, notes: 'both' },
      },
      { cookie: h.programmer.cookie },
    );
    expect(imported.status).toBe(200);

    const list = (await h.get<CuelistWithCues>(`/cuelists/${imported.body.cuelist.id}`)).body;
    expect(list.name).toBe('Sunday Service');
    expect(list.externalRef).toMatchObject({
      source: 'pco',
      serviceTypeId: '1001',
      planId: '5001',
    });
    expect(list.cues.map((c) => [c.number, c.name])).toEqual([
      ['1', 'Pre-Service Countdown'],
      ['2', '— Welcome —'],
      ['3', 'Welcome & Announcements'],
      ['4', '— Worship —'],
      ['5', 'Amazing Grace (G)'],
      ['6', 'Great Are You Lord (D)'],
      ['7', 'Opening Prayer'],
      ['8', '— Message —'],
      ['9', 'Sermon: Hope in Advent'],
      ['10', 'Sermon Video'],
      ['11', 'Closing Song (A)'],
      ['12', 'Post-Service Playlist'],
    ]);
    expect(list.cues.find((c) => c.number === '1')?.notes).toContain('Lighting: House to half');
    expect(list.cues.find((c) => c.number === '7')?.notes).toBe(
      'Prayer, low wash\n\nLighting: Dim to 30%',
    );
    expect(list.cues.map((c) => c.externalRef?.itemId)).toEqual(
      Array.from({ length: 12 }, (_, i) => String(9001 + i)),
    );
    expect(list.cues.every((c) => Object.keys(c.values).length === 0)).toBe(true);
  });
});
