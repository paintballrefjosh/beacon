import type {
  CueRecord,
  CuelistRecord,
  PcoImportSummary,
  PcoSyncDiff,
  Snapshot,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IMPORT_DEDUPE_MS,
  MAX_RESTORE_POINTS,
  RestorePointService,
  SERVICE_DEDUPE_MS,
  SERVICE_IDLE_MS,
  formatRestorePointTime,
  restorePointName,
} from '../src/catalog/restore-points.js';
import { disposeAll } from './helpers.js';
import { MockPco, sundayServiceTypes } from './pco-mock.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const MIN = 60_000;
const HOUR = 60 * MIN;

const snapshotsOf = async (h: Harness): Promise<Snapshot[]> => {
  await h.server.services.restorePoints.settled();
  return (await h.get<Snapshot[]>(`/shows/${h.show.id}/snapshots`)).body;
};
const autoOf = async (h: Harness, reason: string) =>
  (await snapshotsOf(h)).filter((s) => s.kind === 'auto' && s.reason === reason);

/** A cuelist with `n` cues. */
async function cuelist(h: Harness, name: string, n = 2, extra: Record<string, unknown> = {}) {
  const list = await h.ok<CuelistRecord>('cuelist.create', { name, ...extra });
  for (let i = 0; i < n; i++) await h.ok<CueRecord>('cue.create', { cuelistId: list.id });
  return list;
}

describe('restore point names', () => {
  it('is "Before service · Sun 9:02 AM" and "Before Planning Center import"', () => {
    const at = new Date(2026, 10, 22, 9, 2).getTime(); // a Sunday, local time
    expect(formatRestorePointTime(at)).toBe('Sun 9:02 AM');
    expect(restorePointName('service', at)).toBe('Before service · Sun 9:02 AM');
    expect(restorePointName('import', at)).toBe('Before Planning Center import');
    expect(formatRestorePointTime(new Date(2026, 10, 22, 0, 5).getTime())).toBe('Sun 12:05 AM');
    expect(formatRestorePointTime(new Date(2026, 10, 22, 13, 30).getTime())).toBe('Sun 1:30 PM');
  });
});

describe('restore point at the start of a service', () => {
  it('is taken on the first GO and not again while the show keeps playing', async () => {
    const h = await harness();
    const list = await cuelist(h, 'Sunday', 3);
    expect(await snapshotsOf(h)).toEqual([]);

    h.clock.now += HOUR;
    await h.ok('cuelist.go', { cuelistId: list.id });
    const first = await autoOf(h, 'service');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'auto', reason: 'service', showId: h.show.id });
    expect(first[0]?.name).toMatch(/^Before service · [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM)$/);

    // More GOs within the idle time, however many, take nothing.
    for (let i = 0; i < 2; i++) {
      h.clock.now += HOUR; // each gap is shorter than the 2 h idle time
      await h.ok('cuelist.go', { cuelistId: list.id });
    }
    expect(await autoOf(h, 'service')).toHaveLength(1);
  });

  it('is taken again by the first GO after the show has been idle for two hours', async () => {
    const h = await harness();
    const list = await cuelist(h, 'Sunday');
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(1);

    h.clock.now += SERVICE_IDLE_MS - MIN;
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(1);

    // Idle again for the full two hours: the next service.
    h.clock.now += SERVICE_IDLE_MS;
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(2);
  });

  it('counts a jump as playback, but not the House cuelist or Back', async () => {
    const h = await harness();
    // Every show has its House cuelist (number 1000) with the house look in it.
    const house = (await h.get<CuelistRecord[]>('/cuelists')).body.find((l) => l.number === 1000);
    expect(house).toBeDefined();
    const list = await cuelist(h, 'Sunday', 3);
    await h.ok('cuelist.go', { cuelistId: house?.id });
    await h.ok('cuelist.back', { cuelistId: house?.id });
    await h.ok('cuelist.back', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toEqual([]);

    await h.ok('cuelist.jump', { cuelistId: list.id, cueNumber: '2' });
    expect(await autoOf(h, 'service')).toHaveLength(1);
  });

  it('is taken when Show Lock goes on, by anyone with show.lock, once', async () => {
    const h = await harness();
    // (Show Lock only takes one when something changed since the last snapshot: the default.)
    await h.ok('cuelist.create', { name: 'Sunday' });
    await h.ok('show.lock', {}, { cookie: h.operator.cookie });
    expect(await autoOf(h, 'service')).toHaveLength(1);
    // Locking a locked show, or locking again soon after unlocking, adds nothing.
    await h.ok('show.lock', {}, { cookie: h.operator.cookie });
    await h.ok('show.unlock', {});
    h.clock.now += 10 * MIN;
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toHaveLength(1);
  });

  it('makes Show Lock and the first GO around it one restore point, not two', async () => {
    const h = await harness();
    const list = await cuelist(h, 'Sunday');
    await h.ok('show.lock', {});
    h.clock.now += SERVICE_DEDUPE_MS - MIN;
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(1);

    // The other way round, and after the window the first GO does take its own.
    const g = await harness();
    const sunday = await cuelist(g, 'Sunday');
    await g.ok('cuelist.go', { cuelistId: sunday.id });
    await g.ok('show.lock', {});
    expect(await autoOf(g, 'service')).toHaveLength(1);

    const later = await harness();
    const third = await cuelist(later, 'Sunday');
    await later.ok('show.lock', {});
    await later.server.services.restorePoints.settled();
    later.clock.now += SERVICE_DEDUPE_MS + MIN;
    await later.ok('cuelist.go', { cuelistId: third.id });
    expect(await autoOf(later, 'service')).toHaveLength(2);
  });

  it('does not delay or fail a GO when the copy cannot be made', async () => {
    const h = await harness();
    const list = await cuelist(h, 'Sunday');
    const { catalog } = h.server.services;
    catalog.snapshots.create = () => Promise.reject(new Error('disk full'));
    const go = await h.run('cuelist.go', { cuelistId: list.id });
    expect(go.status).toBe(200);
    await h.server.services.restorePoints.settled();
  });

  it('remembers across a restart: a recent restore point means no second one', async () => {
    const h = await harness();
    const list = await cuelist(h, 'Sunday');
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(1);

    // A new service object (a restarted server) has seen no GO, but finds the restore point.
    const restarted = new RestorePointService({
      catalog: h.server.services.catalog,
      currentShowId: () => h.show.id,
      now: () => h.clock.now,
      logger: { warn: () => undefined },
    });
    restarted.noteGo({ number: 1, name: 'Sunday' });
    await restarted.settled();
    expect(await autoOf(h, 'service')).toHaveLength(1);

    // Idle for two hours since that GO: the next service takes its own.
    h.clock.now += SERVICE_IDLE_MS;
    restarted.noteGo({ number: 1, name: 'Sunday' });
    await restarted.settled();
    expect(await autoOf(h, 'service')).toHaveLength(2);
  });

  it('shares one snapshot between requests that arrive together', async () => {
    const h = await harness();
    const service = h.server.services.restorePoints;
    const [a, b] = await Promise.all([service.take('service'), service.take('service')]);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(await autoOf(h, 'service')).toHaveLength(1);
  });
});

describe('restoring a restore point', () => {
  it('puts the show back, after taking a safety copy that can undo it', async () => {
    const h = await harness();
    await cuelist(h, 'Before');
    await h.ok('show.lock', {});
    await h.ok('show.unlock', {});
    const [point] = await autoOf(h, 'service');
    await cuelist(h, 'Added during the service');
    expect(((await h.get<CuelistRecord[]>('/cuelists')).body ?? []).map((l) => l.name)).toContain(
      'Added during the service',
    );

    h.clock.now += MIN;
    const restored = await h.ok<{ safetySnapshot: Snapshot }>('snapshot.restore', {
      snapshotId: point?.id,
    });
    expect(restored.safetySnapshot).toMatchObject({ kind: 'auto', reason: 'restore' });
    expect(restored.safetySnapshot.name).toBe(`Before restoring "${point?.name}"`);
    const names = (await h.get<CuelistRecord[]>('/cuelists')).body.map((l) => l.name);
    expect(names).toContain('Before');
    expect(names).not.toContain('Added during the service');

    // And the safety copy brings the lost work back.
    await h.ok('snapshot.restore', { snapshotId: restored.safetySnapshot.id });
    expect((await h.get<CuelistRecord[]>('/cuelists')).body.map((l) => l.name)).toContain(
      'Added during the service',
    );
  });

  it('stays a show.manage permission: Operators and Programmers cannot restore', async () => {
    const h = await harness();
    await h.ok('show.lock', {});
    await h.ok('show.unlock', {});
    const [point] = await autoOf(h, 'service');
    for (const who of [h.operator, h.programmer]) {
      const res = await h.run(
        'snapshot.restore',
        { snapshotId: point?.id },
        { cookie: who.cookie },
      );
      expect(res.status).toBe(403);
    }
  });
});

describe('restore point before a Planning Center import', () => {
  async function setup() {
    const mock = await new MockPco().start();
    mock.serviceTypes = sundayServiceTypes();
    const h = await harness({
      server: { pco: { baseUrl: mock.url, sleep: () => Promise.resolve() } },
    });
    await h.ok('pco.configure', { appId: mock.appId, secret: mock.secret });
    return { h, mock };
  }
  const input = (name: string) => ({
    serviceTypeId: '1001',
    planId: '5001',
    target: { newCuelist: { name } },
    options: {},
  });

  it('keeps the show as it was before the plan came in', async () => {
    const { h, mock } = await setup();
    await h.ok('cuelist.create', { name: 'Existing' });
    expect(await autoOf(h, 'import')).toEqual([]);

    const summary = await h.ok<PcoImportSummary>('pco.importPlan', input('Sunday Service'));
    const points = await autoOf(h, 'import');
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ name: 'Before Planning Center import', kind: 'auto' });

    // Restoring it removes what the import added and keeps what was there.
    await h.ok('snapshot.restore', { snapshotId: points[0]?.id });
    const names = (await h.get<CuelistRecord[]>('/cuelists')).body.map((l) => l.name);
    expect(names).toContain('Existing');
    expect(names).not.toContain(summary.cuelist.name);
    await mock.stop();
  });

  it('does not stack restore points for imports minutes apart, and not for a failed import', async () => {
    const { h, mock } = await setup();
    await h.ok('pco.importPlan', input('First'));
    h.clock.now += IMPORT_DEDUPE_MS - MIN;
    await h.ok('pco.importPlan', input('Second'));
    expect(await autoOf(h, 'import')).toHaveLength(1);
    h.clock.now += 2 * MIN;
    await h.ok('pco.importPlan', input('Third'));
    expect(await autoOf(h, 'import')).toHaveLength(2);

    // An import that is refused before it changes anything leaves no restore point.
    h.clock.now += HOUR;
    const refused = await h.run('pco.importPlan', { ...input('Fourth'), planId: '424242' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(await autoOf(h, 'import')).toHaveLength(2);
    await mock.stop();
  });

  it('is taken before a sync that changes things, not for a dry run', async () => {
    const { h, mock } = await setup();
    const summary = await h.ok<PcoImportSummary>('pco.importPlan', input('Sunday Service'));
    const plan = mock.plan('1001', '5001');
    (plan.items.find((i) => i.id === '9005') as { title: string }).title = 'Renamed song';
    h.clock.now += HOUR;

    const dry = await h.ok<PcoSyncDiff>('pco.syncPlan', {
      cuelistId: summary.cuelist.id,
      dryRun: true,
    });
    expect(dry.changed).toBe(true);
    expect(await autoOf(h, 'import')).toHaveLength(1);

    await h.ok('pco.syncPlan', { cuelistId: summary.cuelist.id });
    const points = await autoOf(h, 'import');
    expect(points).toHaveLength(2);
    // The newest one is from just before the sync: the song still has its old name.
    await h.ok('snapshot.restore', { snapshotId: points[0]?.id });
    const cues = (await h.get<CueRecord[]>(`/cuelists/${summary.cuelist.id}/cues`)).body;
    expect(cues.some((c) => c.name === 'Renamed song')).toBe(false);
    expect(cues.some((c) => c.externalRef?.itemId === '9005')).toBe(true);
    await mock.stop();
  });
});

describe('retention', () => {
  it('keeps the newest restore points per show and never prunes the one just taken', async () => {
    const h = await harness();
    const { catalog } = h.server.services;
    const service = new RestorePointService({
      catalog,
      currentShowId: () => h.show.id,
      now: () => h.clock.now,
      logger: { warn: () => undefined },
      maxRestorePoints: 3,
    });
    await h.ok('snapshot.create', { name: 'Manual one' });
    for (let i = 0; i < 5; i++) {
      h.clock.now += HOUR;
      const taken = await service.take('import');
      expect(taken).not.toBeNull();
      expect(catalog.snapshots.get(taken?.id ?? '')).toBeDefined();
    }
    const all = catalog.snapshots.list(h.show.id);
    expect(all.filter((s) => s.reason === 'import')).toHaveLength(3);
    // The oldest two are gone, the newest three stay, and the manual snapshot is untouched.
    expect(all.map((s) => s.name)).toContain('Manual one');
    expect(all).toHaveLength(4);
  });

  it('keeps a generous default of restore points', () => {
    expect(MAX_RESTORE_POINTS).toBeGreaterThanOrEqual(30);
  });
});
