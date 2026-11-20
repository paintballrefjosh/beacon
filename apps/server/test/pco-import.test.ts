import type {
  CueRecord,
  CuelistRecord,
  PcoImportSummary,
  PcoPlanItem,
  PcoPlanSummary,
  PcoServiceType,
  PcoStatus,
  PcoSyncDiff,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createToken, disposeAll } from './helpers.js';
import { MockPco, sundayServiceTypes } from './pco-mock.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

interface Env {
  h: Harness;
  mock: MockPco;
  sleeps: number[];
}

async function setup(connect = true): Promise<Env> {
  const mock = await new MockPco().start();
  mock.serviceTypes = sundayServiceTypes();
  const sleeps: number[] = [];
  const h = await harness({
    server: {
      pco: {
        baseUrl: mock.url,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      },
    },
  });
  if (connect) await h.ok('pco.configure', { appId: mock.appId, secret: mock.secret });
  return { h, mock, sleeps };
}

const importInput = (options: Record<string, unknown> = {}, name = 'Sunday Service') => ({
  serviceTypeId: '1001',
  planId: '5001',
  target: { newCuelist: { name } },
  options,
});

const cuesOf = async (h: Harness, cuelistId: string): Promise<CueRecord[]> =>
  (await h.get<CueRecord[]>(`/cuelists/${cuelistId}/cues`)).body;

const importPlan = (env: Env, extra: Record<string, unknown> = {}, name?: string) =>
  env.h.ok<PcoImportSummary>('pco.importPlan', importInput(extra, name));

describe('PCO connection', () => {
  it('starts unconfigured, connects with a token and reports the last test', async () => {
    const { h, mock } = await setup(false);
    expect((await h.get<PcoStatus>('/integrations/pco')).body).toEqual({
      configured: false,
      appId: null,
      lastTest: null,
    });

    const status = await h.ok<PcoStatus>('pco.configure', {
      appId: mock.appId,
      secret: mock.secret,
    });
    expect(status).toMatchObject({
      configured: true,
      appId: mock.appId,
      lastTest: { ok: true, message: 'Connected to Grace Community Church' },
    });
    expect(mock.requests[0]?.authorization).toBe(mock.expectedAuthorization);
    expect((await h.get<PcoStatus>('/integrations/pco')).body).toEqual(status);

    const again = await h.ok<PcoStatus>('pco.test');
    expect(again.lastTest?.ok).toBe(true);
  });

  it('records a rejected token in the status instead of failing', async () => {
    const { h, mock } = await setup(false);
    const status = await h.ok<PcoStatus>('pco.configure', { appId: mock.appId, secret: 'wrong' });
    expect(status.configured).toBe(true);
    expect(status.lastTest).toMatchObject({
      ok: false,
      message: 'Planning Center rejected the token',
    });
    // Reading with a bad token is a clear, non-auth-session error (CONFLICT, not 401).
    const res = await h.get<{ error: { code: string; message: string } }>(
      '/integrations/pco/service-types',
    );
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('Planning Center rejected the token');
  });

  it('skips the test with verify: false and can disconnect', async () => {
    const { h, mock } = await setup(false);
    const status = await h.ok<PcoStatus>('pco.configure', {
      appId: mock.appId,
      secret: mock.secret,
      verify: false,
    });
    expect(status.lastTest).toBeNull();
    expect(mock.requests).toHaveLength(0);
    const gone = await h.ok<PcoStatus>('pco.disconnect');
    expect(gone).toEqual({ configured: false, appId: null, lastTest: null });
    expect((await h.run('pco.test')).status).toBe(409);
    expect((await h.get('/integrations/pco/service-types')).status).toBe(409);
  });

  it('needs integrations.manage to change it and program.edit to read', async () => {
    const { h, mock } = await setup();
    const programmer = { cookie: h.programmer.cookie };
    const operator = { cookie: h.operator.cookie };
    for (const name of ['pco.configure', 'pco.disconnect', 'pco.test']) {
      expect((await h.run(name, { appId: 'a', secret: 'b' }, programmer)).status, name).toBe(403);
    }
    expect((await h.get('/integrations/pco', h.programmer.cookie)).status).toBe(200);
    expect((await h.get('/integrations/pco/service-types', h.programmer.cookie)).status).toBe(200);
    expect((await h.get('/integrations/pco', h.operator.cookie)).status).toBe(403);
    expect((await h.run('pco.importPlan', importInput(), operator)).status).toBe(403);
    void mock;
  });

  it('never leaks the secret: settings, audit log, status, errors, change events', async () => {
    const { h, mock } = await setup(false);
    await h.ok('pco.configure', { appId: mock.appId, secret: mock.secret });
    await h.run('pco.configure', { appId: mock.appId, secret: `${mock.secret}-bad` });
    await h.ok('pco.configure', { appId: mock.appId, secret: mock.secret });
    mock.rejectAll = true;
    const failed = await h.get('/integrations/pco/service-types');
    mock.rejectAll = false;
    const okResponse = await h.get('/integrations/pco');

    const everything = JSON.stringify([
      (await h.get('/settings')).body,
      (await h.get('/settings/ui')).body,
      (await h.get('/audit?limit=200')).body,
      okResponse.body,
      failed.body,
      h.events,
      (await h.get('/commands')).body,
    ]);
    expect(everything).not.toContain(mock.secret);
    expect(everything).not.toContain('-bad');
    // The audit log did record the calls, with the secret masked.
    const audit = (await h.get<{ command: string; input: unknown }[]>('/audit?limit=200')).body;
    const configured = audit.filter((e) => e.command === 'pco.configure');
    expect(configured).toHaveLength(3);
    for (const entry of configured) {
      expect(entry.input).toMatchObject({ appId: mock.appId, secret: '[redacted]' });
    }
  });
});

describe('PCO read API', () => {
  it('serves service types, plans and normalized items', async () => {
    const { h } = await setup();
    const types = (await h.get<PcoServiceType[]>('/integrations/pco/service-types')).body;
    expect(types.map((t) => t.name)).toEqual(['Sunday Morning', 'Wednesday Youth']);

    const plans = (
      await h.get<PcoPlanSummary[]>('/integrations/pco/service-types/1001/plans?future=true')
    ).body;
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      id: '5001',
      title: 'Advent 1',
      seriesTitle: 'Hope',
      itemsCount: 12,
    });
    const all = (
      await h.get<PcoPlanSummary[]>('/integrations/pco/service-types/1001/plans?future=false')
    ).body;
    expect(all.map((p) => p.id)).toEqual(['5001', '5000']);

    const items = (
      await h.get<PcoPlanItem[]>('/integrations/pco/plans/5001/items?serviceTypeId=1001')
    ).body;
    expect(items).toHaveLength(12);
    expect(items[4]).toMatchObject({ title: 'Amazing Grace', type: 'song', songKey: 'G' });

    expect((await h.get('/integrations/pco/plans/5001/items')).status).toBe(400);
    expect((await h.get('/integrations/pco/plans/777/items?serviceTypeId=1001')).status).toBe(404);
    expect((await h.get('/integrations/pco/service-types/..%2Fx/plans')).status).toBe(400);
  });

  it('honours Retry-After on a rate limit and still answers', async () => {
    const { h, mock, sleeps } = await setup();
    mock.rateLimit = { count: 1, retryAfter: '7' };
    expect((await h.get('/integrations/pco/service-types')).status).toBe(200);
    expect(sleeps).toEqual([7000]);
  });
});

describe('pco.importPlan', () => {
  it('imports every item into a new cuelist with names, notes, numbers and references', async () => {
    const env = await setup();
    const summary = await importPlan(env);
    expect(summary.cuelist).toMatchObject({ name: 'Sunday Service', created: true, linked: true });
    expect(summary.plan).toMatchObject({ id: '5001', title: 'Advent 1' });
    expect(summary.counts).toEqual({
      created: 12,
      items: 12,
      skippedHeaders: 0,
      skippedPrePost: 0,
    });

    const cues = await cuesOf(env.h, summary.cuelist.id);
    expect(cues.map((c) => c.number)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
      '11',
      '12',
    ]);
    expect(cues.map((c) => c.name)).toEqual([
      'Pre-Service Countdown',
      '— Welcome —',
      'Welcome & Announcements',
      '— Worship —',
      'Amazing Grace',
      'Great Are You Lord',
      'Opening Prayer',
      '— Message —',
      'Sermon: Hope in Advent',
      'Sermon Video',
      'Closing Song',
      'Post-Service Playlist',
    ]);
    expect(cues[0]?.notes).toBe(
      '5 minute countdown video\n\nLighting: House to half, stage warm wash',
    );
    expect(cues[2]?.notes).toBe('Pastor Dave\n\nAudio: Lapel mic');
    expect(cues[4]?.notes).toBe('Lighting: Slow build to bridge\nAudio: Acoustic intro');
    expect(cues[1]?.notes).toBeUndefined();
    cues.forEach((c, i) => {
      expect(c.values).toEqual({});
      expect(c.effects).toEqual([]);
      expect(c.mode).toBe('blocked');
      expect(c.externalRef).toEqual({
        source: 'pco',
        planId: '5001',
        itemId: String(9001 + i),
      });
    });

    const list = (await env.h.get<CuelistRecord>(`/cuelists/${summary.cuelist.id}`)).body;
    expect(list.externalRef).toMatchObject({
      source: 'pco',
      serviceTypeId: '1001',
      planId: '5001',
      options: { includeHeaders: true, includePrePost: true, notes: 'both', songKey: false },
    });
    expect(Date.parse(list.externalRef?.importedAt ?? '')).not.toBeNaN();
  });

  it('can skip headers and pre/post items', async () => {
    const env = await setup();
    const summary = await importPlan(env, { includeHeaders: false, includePrePost: false });
    expect(summary.counts).toMatchObject({ created: 7, skippedHeaders: 3, skippedPrePost: 2 });
    const cues = await cuesOf(env.h, summary.cuelist.id);
    expect(cues.map((c) => c.name)).toEqual([
      'Welcome & Announcements',
      'Amazing Grace',
      'Great Are You Lord',
      'Opening Prayer',
      'Sermon: Hope in Advent',
      'Sermon Video',
      'Closing Song',
    ]);
    expect(cues.map((c) => c.number)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
  });

  it('numbers from start by step, with up to two decimals', async () => {
    const env = await setup();
    const a = await importPlan(env, { numbering: { start: 10, step: 5 } });
    expect((await cuesOf(env.h, a.cuelist.id)).map((c) => c.number).slice(0, 3)).toEqual([
      '10',
      '15',
      '20',
    ]);
    const b = await importPlan(env, { numbering: { start: 0.5, step: 0.25 } }, 'Quarter steps');
    expect((await cuesOf(env.h, b.cuelist.id)).map((c) => c.number).slice(0, 4)).toEqual([
      '0.5',
      '0.75',
      '1',
      '1.25',
    ]);
    const bad = await env.h.run(
      'pco.importPlan',
      importInput({ numbering: { start: 1, step: 0.005 } }),
    );
    expect(bad.status).toBe(400);
    const huge = await env.h.run(
      'pco.importPlan',
      importInput({ numbering: { start: 999990, step: 100 } }),
    );
    expect(huge.status).toBe(400);
  });

  it('supports the notes modes, note categories and song keys', async () => {
    const env = await setup();
    const byMode = async (options: Record<string, unknown>) => {
      const s = await importPlan(env, options, `n-${JSON.stringify(options)}`);
      return cuesOf(env.h, s.cuelist.id);
    };
    const description = await byMode({ notes: 'description' });
    expect(description[6]?.notes).toBe('Prayer, low wash');
    expect(description[4]?.notes).toBeUndefined();
    const notes = await byMode({ notes: 'notes' });
    expect(notes[6]?.notes).toBe('Lighting: Dim to 30%');
    expect(notes[0]?.notes).toBe('Lighting: House to half, stage warm wash');
    const none = await byMode({ notes: 'none' });
    expect(none.every((c) => c.notes === undefined)).toBe(true);
    const lighting = await byMode({ notes: 'notes', noteCategories: ['Lighting'], songKey: true });
    expect(lighting[4]?.notes).toBe('Lighting: Slow build to bridge');
    expect(lighting[2]?.notes).toBeUndefined();
    expect(lighting[4]?.name).toBe('Amazing Grace (G)');
    expect(lighting[5]?.name).toBe('Great Are You Lord (D)');
    expect(lighting[3]?.name).toBe('— Worship —');
  });

  it('applies the cue template', async () => {
    const env = await setup();
    const s = await importPlan(env, {
      cueTemplate: { mode: 'tracking', fadeInSec: 3, fadeOutSec: 1, delayInSec: 0.5 },
    });
    const cues = await cuesOf(env.h, s.cuelist.id);
    for (const cue of cues) {
      expect(cue.mode).toBe('tracking');
      expect(cue.timing).toMatchObject({ fadeInSec: 3, fadeOutSec: 1, delayInSec: 0.5 });
    }
  });

  it('imports into an existing cuelist behind its last cue and links it', async () => {
    const env = await setup();
    const list = await env.h.ok<CuelistRecord>('cuelist.create', { name: 'Existing' });
    await env.h.ok('cue.create', { cuelistId: list.id, number: '1', name: 'House' });
    await env.h.ok('cue.create', { cuelistId: list.id, number: '4.5', name: 'Mine' });
    const s = await env.h.ok<PcoImportSummary>('pco.importPlan', {
      serviceTypeId: '1001',
      planId: '5001',
      target: { cuelistId: list.id },
      options: { includeHeaders: false, includePrePost: false },
    });
    expect(s.cuelist).toMatchObject({ id: list.id, created: false, linked: true });
    const cues = await cuesOf(env.h, list.id);
    expect(cues.map((c) => c.number)).toEqual(['1', '4.5', '5', '6', '7', '8', '9', '10', '11']);
    expect(cues[0]?.externalRef).toBeUndefined();
    expect((await env.h.get<CuelistRecord>(`/cuelists/${list.id}`)).body.externalRef?.planId).toBe(
      '5001',
    );

    // The same plan twice is a conflict that points at the re-sync.
    const again = await env.h.run<{ error: { message: string } }>('pco.importPlan', {
      serviceTypeId: '1001',
      planId: '5001',
      target: { cuelistId: list.id },
    });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain('pco.syncPlan');
    expect(
      (
        await env.h.run('pco.importPlan', {
          serviceTypeId: '1001',
          planId: '5001',
          target: { cuelistId: '00000000-0000-4000-8000-000000000000' },
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it('reports a missing show, unknown plans, empty plans and not being connected', async () => {
    const env = await setup();
    const unknown = await env.h.run('pco.importPlan', { ...importInput(), planId: '424242' });
    expect(unknown.status).toBe(404);
    const empty = await env.h.run('pco.importPlan', { ...importInput(), planId: '5000' });
    expect(empty.status).toBe(409);

    await env.h.ok('pco.disconnect');
    const notConnected = await env.h.run<{ error: { message: string } }>(
      'pco.importPlan',
      importInput(),
    );
    expect(notConnected.status).toBe(409);
    expect(notConnected.body.error.message).toContain('not connected');
  });

  it('is one undo step, and redo brings it back', async () => {
    const env = await setup();
    const s = await importPlan(env);
    expect((await env.h.get<CuelistRecord[]>('/cuelists')).body).toHaveLength(2); // + house look
    const undone = await env.h.ok<{ applied: number; entries: { summary: string }[] }>('undo');
    expect(undone.applied).toBe(1);
    expect(undone.entries[0]?.summary).toContain('Imported 12 cues');
    expect((await env.h.get<CuelistRecord[]>('/cuelists')).body.map((l) => l.id)).not.toContain(
      s.cuelist.id,
    );
    await env.h.ok('redo');
    expect(await cuesOf(env.h, s.cuelist.id)).toHaveLength(12);
  });

  it('keeps the reference through cue edits and cuelist duplication', async () => {
    const env = await setup();
    const s = await importPlan(env);
    const cue = (await cuesOf(env.h, s.cuelist.id))[4] as CueRecord;
    const renamed = await env.h.ok<CueRecord>('cue.update', { cueId: cue.id, name: 'Renamed' });
    expect(renamed.externalRef).toEqual(cue.externalRef);
    const copy = await env.h.ok<{ id: string; externalRef?: unknown; cues: CueRecord[] }>(
      'cuelist.duplicate',
      {
        cuelistId: s.cuelist.id,
      },
    );
    expect(copy.externalRef).toMatchObject({ planId: '5001' });
    expect(copy.cues.every((c) => c.externalRef?.planId === '5001')).toBe(true);
    const cleared = await env.h.ok<CueRecord>('cue.update', { cueId: cue.id, externalRef: null });
    expect(cleared.externalRef).toBeUndefined();
    const created = await env.h.ok<CueRecord>('cue.create', {
      cuelistId: s.cuelist.id,
      name: 'Linked by hand',
      externalRef: { source: 'pco', planId: '5001', itemId: '9005' },
    });
    expect(created.externalRef?.itemId).toBe('9005');
  });
});

describe('pco.syncPlan', () => {
  /** Edit the mock plan like a worship leader would between import and Sunday. */
  function editPlan(mock: MockPco): void {
    const plan = mock.plan('1001', '5001');
    const find = (id: string) => plan.items.find((i) => i.id === id);
    // Rename a song (and change its notes), add a song after it, remove two items.
    (find('9005') as { title: string }).title = 'Amazing Grace (Live)';
    (find('9005') as { notes: { category: string; content: string }[] }).notes = [
      { category: 'Lighting', content: 'Build earlier' },
    ];
    plan.items = plan.items.filter((i) => i.id !== '9010' && i.id !== '9011');
    plan.items.splice(5, 0, {
      id: '9100',
      title: 'New Song',
      item_type: 'song',
      sequence: 0,
      description: 'Added Friday',
    });
    plan.items.forEach((item, i) => (item.sequence = i + 1));
  }

  async function programmedCue(env: Env, cueId: string): Promise<void> {
    const [fixture] = await addFixtures(env.h, rgbwPar(), {
      count: 1,
      universe: 1,
      startAddress: 1,
    });
    await env.h.ok('cue.update', {
      cueId,
      values: { [(fixture as { id: string }).id]: { Dimmer: { kind: 'raw', value: 0.6 } } },
    });
  }

  it('renames, inserts between neighbours, deletes empty and flags programmed cues', async () => {
    const env = await setup();
    const s = await importPlan(env);
    const before = await cuesOf(env.h, s.cuelist.id);
    const programmed = before.find((c) => c.externalRef?.itemId === '9011') as CueRecord;
    await programmedCue(env, programmed.id);
    // A manual timing the sync must not touch.
    const grace = before.find((c) => c.externalRef?.itemId === '9005') as CueRecord;
    await env.h.ok('cue.setTiming', { cueId: grace.id, timing: { fadeInSec: 7 } });

    editPlan(env.mock);
    const diff = await env.h.ok<PcoSyncDiff>('pco.syncPlan', { cuelistId: s.cuelist.id });
    expect(diff).toMatchObject({ dryRun: false, changed: true, skipped: [] });
    expect(diff.added).toEqual([{ itemId: '9100', number: '5.5', name: 'New Song', type: 'song' }]);
    expect(diff.updated).toHaveLength(1);
    expect(diff.updated[0]).toMatchObject({
      number: '5',
      name: { from: 'Amazing Grace', to: 'Amazing Grace (Live)' },
      notes: {
        from: 'Lighting: Slow build to bridge\nAudio: Acoustic intro',
        to: 'Lighting: Build earlier',
      },
    });
    expect(diff.removed).toEqual([
      {
        cueId: before.find((c) => c.externalRef?.itemId === '9010')?.id,
        number: '10',
        name: 'Sermon Video',
        action: 'deleted',
      },
      { cueId: programmed.id, number: '11', name: '(removed) Closing Song', action: 'flagged' },
    ]);
    expect(diff.unchanged).toBe(9);

    const after = await cuesOf(env.h, s.cuelist.id);
    expect(after.map((c) => c.number)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '5.5',
      '6',
      '7',
      '8',
      '9',
      '11',
      '12',
    ]);
    const graceAfter = after.find((c) => c.id === grace.id) as CueRecord;
    expect(graceAfter.name).toBe('Amazing Grace (Live)');
    expect(graceAfter.notes).toBe('Lighting: Build earlier');
    expect(graceAfter.timing.fadeInSec).toBe(7); // timing untouched
    expect(after.find((c) => c.number === '5.5')).toMatchObject({
      name: 'New Song',
      notes: 'Added Friday',
      values: {},
      externalRef: { source: 'pco', planId: '5001', itemId: '9100' },
    });
    const flagged = after.find((c) => c.id === programmed.id) as CueRecord;
    expect(flagged.name).toBe('(removed) Closing Song');
    expect(Object.keys(flagged.values)).toHaveLength(1); // values kept
    expect(after.find((c) => c.externalRef?.itemId === '9010')).toBeUndefined();

    const list = (await env.h.get<CuelistRecord>(`/cuelists/${s.cuelist.id}`)).body;
    expect(Date.parse(list.externalRef?.syncedAt ?? '')).not.toBeNaN();

    // A second sync finds nothing to do (and does not stack the prefix).
    const second = await env.h.ok<PcoSyncDiff>('pco.syncPlan', { cuelistId: s.cuelist.id });
    expect(second.changed).toBe(false);
    expect(second.removed).toEqual([
      { cueId: programmed.id, number: '11', name: '(removed) Closing Song', action: 'flagged' },
    ]);
    expect((await cuesOf(env.h, s.cuelist.id)).find((c) => c.id === programmed.id)?.name).toBe(
      '(removed) Closing Song',
    );
  });

  it('dry run reports the same diff and changes nothing', async () => {
    const env = await setup();
    const s = await importPlan(env);
    const before = await cuesOf(env.h, s.cuelist.id);
    editPlan(env.mock);
    const dry = await env.h.ok<PcoSyncDiff>('pco.syncPlan', {
      cuelistId: s.cuelist.id,
      dryRun: true,
    });
    expect(dry).toMatchObject({ dryRun: true, changed: true });
    expect(dry.added).toHaveLength(1);
    expect(dry.updated).toHaveLength(1);
    expect(dry.removed.map((r) => r.action)).toEqual(['deleted', 'deleted']);
    expect(await cuesOf(env.h, s.cuelist.id)).toEqual(before);
    const real = await env.h.ok<PcoSyncDiff>('pco.syncPlan', { cuelistId: s.cuelist.id });
    expect({ ...real, dryRun: true }).toEqual(dry);
  });

  it('is one undo step', async () => {
    const env = await setup();
    const s = await importPlan(env);
    const before = await cuesOf(env.h, s.cuelist.id);
    editPlan(env.mock);
    await env.h.ok('pco.syncPlan', { cuelistId: s.cuelist.id });
    const undone = await env.h.ok<{ applied: number }>('undo');
    expect(undone.applied).toBe(1);
    expect(await cuesOf(env.h, s.cuelist.id)).toEqual(before);
  });

  it('does not delete a cue another cue links to, and leaves unlinked cues alone', async () => {
    const env = await setup();
    const s = await importPlan(env);
    const cues = await cuesOf(env.h, s.cuelist.id);
    const target = cues.find((c) => c.externalRef?.itemId === '9010') as CueRecord;
    const linker = cues.find((c) => c.externalRef?.itemId === '9003') as CueRecord;
    await env.h.ok('cue.update', { cueId: linker.id, link: { cueId: target.id } });
    const mine = await env.h.ok<CueRecord>('cue.create', {
      cuelistId: s.cuelist.id,
      number: '5.1',
      name: 'Mine',
    });
    editPlan(env.mock);
    const diff = await env.h.ok<PcoSyncDiff>('pco.syncPlan', { cuelistId: s.cuelist.id });
    expect(diff.removed.find((r) => r.cueId === target.id)?.action).toBe('flagged');
    const after = await cuesOf(env.h, s.cuelist.id);
    expect(after.find((c) => c.id === mine.id)).toMatchObject({ name: 'Mine' });
    // The new song goes between 5 and its next neighbour (my cue at 5.1): two decimals.
    expect(diff.added[0]?.number).toBe('5.05');
  });

  it('uses the stored mapping, lets options override it, and rejects unlinked cuelists', async () => {
    const env = await setup();
    const s = await importPlan(env, { includeHeaders: false, notes: 'none' });
    const plain = await env.h.ok<PcoSyncDiff>('pco.syncPlan', {
      cuelistId: s.cuelist.id,
      dryRun: true,
    });
    expect(plain.changed).toBe(false); // same mapping as the import
    // Turning headers on adds them between their neighbours.
    const withHeaders = await env.h.ok<PcoSyncDiff>('pco.syncPlan', {
      cuelistId: s.cuelist.id,
      dryRun: true,
      options: { includeHeaders: true },
    });
    expect(withHeaders.added.map((a) => a.name)).toEqual([
      '— Welcome —',
      '— Worship —',
      '— Message —',
    ]);
    expect(withHeaders.added.map((a) => a.number)).toEqual(['1.5', '2.5', '5.5']);

    const plainList = await env.h.ok<CuelistRecord>('cuelist.create', { name: 'Not from PCO' });
    const res = await env.h.run('pco.syncPlan', { cuelistId: plainList.id });
    expect(res.status).toBe(409);
  });

  it('skips new items when there is no free number', async () => {
    const env = await setup();
    const s = await importPlan(env, { numbering: { start: 1, step: 0.01 } });
    editPlan(env.mock);
    const diff = await env.h.ok<PcoSyncDiff>('pco.syncPlan', { cuelistId: s.cuelist.id });
    expect(diff.added).toEqual([]);
    expect(diff.skipped).toHaveLength(1);
    expect(diff.skipped[0]?.reason).toContain('Renumber');
  });
});

describe('Show Lock', () => {
  it('blocks the import and re-sync for non-UI actors while the show is locked', async () => {
    const env = await setup();
    const s = await importPlan(env);
    await env.h.ok('show.lock');
    const token = await createToken(env.h.server, env.h.admin.cookie, { role: 'admin' });
    for (const [name, body] of [
      ['pco.importPlan', importInput()],
      ['pco.syncPlan', { cuelistId: s.cuelist.id }],
      ['pco.configure', { appId: 'a', secret: 'b' }],
    ] as const) {
      expect((await env.h.run(name, body, { token: token.secret })).status, name).toBe(423);
    }
  });
});
