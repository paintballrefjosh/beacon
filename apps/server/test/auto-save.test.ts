import type { CueRecord, CuelistRecord, ShowId, Snapshot } from '@beacon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoSaveService, autoSaveName } from '../src/catalog/auto-save.js';
import type { AutoSaveSettings } from '../src/catalog/auto-save.js';
import { formatRestorePointTime } from '../src/catalog/restore-points.js';
import type { Catalog } from '../src/catalog/catalog.js';
import { disposeAll } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const MIN = 60_000;
const SHOW = 'show-1' as ShowId;

const defaults = (): AutoSaveSettings => ({
  'autosave.enabled': true,
  'autosave.intervalEnabled': true,
  'autosave.intervalMinutes': 30,
  'autosave.onlyIfChanged': true,
  'autosave.changesEnabled': false,
  'autosave.changes': 50,
  'autosave.keep': 48,
});

/** A catalog with just enough of the snapshot repository for the service. */
function fakeCatalog() {
  const stored: Snapshot[] = [];
  const listeners = new Set<(s: Snapshot) => void>();
  let seq = 0;
  const failNext = { value: false };
  const catalog = {
    shows: {
      require: (id: string) => ({ id, name: 'Show', venueId: 'venue-1' }),
      handle: () => ({}),
    },
    venues: {
      require: (id: string) => ({ id, name: 'Venue' }),
      handle: () => ({}),
    },
    snapshots: {
      create: (
        source: { show: { id: string } },
        name: string,
        kind: Snapshot['kind'],
        reason?: Snapshot['reason'],
      ) => {
        if (failNext.value) {
          failNext.value = false;
          return Promise.reject(new Error('disk full'));
        }
        seq += 1;
        const snapshot = {
          id: `snap-${seq}`,
          showId: source.show.id,
          name,
          kind,
          ...(reason ? { reason } : {}),
          createdAt: new Date(1_800_000_000_000 + seq).toISOString(),
        } as Snapshot;
        stored.unshift(snapshot);
        for (const listener of listeners) listener(snapshot);
        return Promise.resolve(snapshot);
      },
      list: (showId: string) => stored.filter((s) => s.showId === showId),
      delete: (id: string) => {
        const index = stored.findIndex((s) => s.id === id);
        if (index >= 0) stored.splice(index, 1);
      },
      onCreated: (listener: (s: Snapshot) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  return { catalog: catalog as unknown as Catalog, stored, failNext };
}

function service(
  settings: Partial<AutoSaveSettings> = {},
  open: { id: ShowId | null } = { id: SHOW },
) {
  const fake = fakeCatalog();
  const current = { ...defaults(), ...settings };
  const warn = vi.fn();
  const svc = new AutoSaveService({
    catalog: fake.catalog,
    currentShowId: () => open.id,
    readSettings: () => ({ ...current }),
    now: () => Date.now(),
    logger: { warn },
  });
  svc.start();
  return { svc, current, open, warn, ...fake };
}

describe('Auto-save name', () => {
  it('is "Auto-save · Thu 10:29 PM"', () => {
    const at = new Date(2026, 10, 26, 22, 29).getTime(); // a Thursday, local time
    expect(formatRestorePointTime(at)).toBe('Thu 10:29 PM');
    expect(autoSaveName(at)).toBe('Auto-save · Thu 10:29 PM');
  });
});

describe('Auto-save: every N minutes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('with "only if something changed", takes one only after a change', async () => {
    const { svc, stored } = service();
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(stored).toEqual([]); // nothing changed: skipped

    svc.noteChange();
    await vi.advanceTimersByTimeAsync(29 * MIN);
    expect(stored).toEqual([]);
    await vi.advanceTimersByTimeAsync(MIN);
    await svc.settled();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ kind: 'auto', reason: 'auto', showId: SHOW });
    expect(stored[0]?.name).toMatch(/^Auto-save · \w{3} \d{1,2}:\d{2} (AM|PM)$/);
    expect(svc.changes).toBe(0);

    // Nothing changed since: the next interval takes none.
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(stored).toHaveLength(1);
  });

  it('without "only if something changed", takes one every interval', async () => {
    const { svc, stored } = service({ 'autosave.onlyIfChanged': false });
    await vi.advanceTimersByTimeAsync(30 * MIN);
    await svc.settled();
    expect(stored).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    await svc.settled();
    expect(stored).toHaveLength(2);
  });

  it('takes none while no show is open', async () => {
    const { svc, stored } = service({ 'autosave.onlyIfChanged': false }, { id: null });
    await vi.advanceTimersByTimeAsync(90 * MIN);
    await svc.settled();
    expect(stored).toEqual([]);
  });

  it('takes none when the interval trigger is off', async () => {
    const { svc, stored } = service({ 'autosave.intervalEnabled': false });
    svc.noteChange();
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    expect(stored).toEqual([]);
  });

  it('opening a show restarts the timer and the counter', async () => {
    const { svc, stored } = service({ 'autosave.onlyIfChanged': false });
    svc.noteChange();
    await vi.advanceTimersByTimeAsync(20 * MIN);
    svc.reset(); // a show was opened
    expect(svc.changes).toBe(0);
    await vi.advanceTimersByTimeAsync(20 * MIN); // 40 minutes since start, 20 since opening
    expect(stored).toEqual([]);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await svc.settled();
    expect(stored).toHaveLength(1);
  });

  it('a different show being open starts over by itself', () => {
    const { svc, open } = service();
    svc.noteChange();
    svc.noteChange();
    expect(svc.changes).toBe(2);
    open.id = 'show-2' as ShowId;
    svc.noteChange();
    expect(svc.changes).toBe(1);
  });
});

describe('Auto-save: after N changes', () => {
  it('takes one when the count is reached and starts counting again', async () => {
    const { svc, stored } = service({
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
      'autosave.intervalEnabled': false,
    });
    for (let i = 0; i < 4; i++) svc.noteChange();
    await svc.settled();
    expect(stored).toEqual([]);
    expect(svc.changes).toBe(4);
    svc.noteChange();
    await svc.settled();
    expect(stored).toHaveLength(1);
    expect(svc.changes).toBe(0);
    for (let i = 0; i < 5; i++) svc.noteChange();
    await svc.settled();
    expect(stored).toHaveLength(2);
  });

  it('does nothing when that trigger is off, or with no show open', async () => {
    const off = service({ 'autosave.changes': 5 });
    for (let i = 0; i < 20; i++) off.svc.noteChange();
    await off.svc.settled();
    expect(off.stored).toEqual([]);

    const closed = service(
      { 'autosave.changesEnabled': true, 'autosave.changes': 5 },
      { id: null },
    );
    for (let i = 0; i < 20; i++) closed.svc.noteChange();
    await closed.svc.settled();
    expect(closed.stored).toEqual([]);
  });

  it('any other snapshot of the open show resets the counter and the timer', async () => {
    vi.useFakeTimers();
    try {
      const { svc, catalog, stored } = service({
        'autosave.changesEnabled': true,
        'autosave.changes': 5,
      });
      for (let i = 0; i < 4; i++) svc.noteChange();
      await vi.advanceTimersByTimeAsync(25 * MIN);
      await catalog.snapshots.create(
        { show: { id: SHOW } } as never,
        'Before service · Sun 9:02 AM',
        'auto',
        'service',
      );
      expect(svc.changes).toBe(0);
      // The timer restarted at the snapshot: 25 minutes later no timed Auto-save is due.
      svc.noteChange();
      await vi.advanceTimersByTimeAsync(25 * MIN);
      await svc.settled();
      expect(stored.filter((s) => s.reason === 'auto')).toEqual([]);
      await vi.advanceTimersByTimeAsync(5 * MIN);
      await svc.settled();
      expect(stored.filter((s) => s.reason === 'auto')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an Auto-save resets the interval timer, so the triggers don't double up", async () => {
    vi.useFakeTimers();
    try {
      const { svc, stored } = service({
        'autosave.changesEnabled': true,
        'autosave.changes': 5,
        'autosave.onlyIfChanged': false,
      });
      await vi.advanceTimersByTimeAsync(20 * MIN);
      for (let i = 0; i < 5; i++) svc.noteChange();
      await svc.settled();
      expect(stored).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(29 * MIN); // 49 minutes in: the old timer would have fired
      expect(stored).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(MIN);
      await svc.settled();
      expect(stored).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes one at a time: changes during a copy do not start a second', async () => {
    const { svc, stored } = service({
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
    });
    for (let i = 0; i < 12; i++) svc.noteChange();
    await svc.settled();
    expect(stored).toHaveLength(1);
  });
});

describe('Auto-save: settings and the master toggle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('applies new settings without a restart', async () => {
    const { svc, current, stored } = service({ 'autosave.onlyIfChanged': false });
    current['autosave.intervalMinutes'] = 5;
    svc.reload();
    await vi.advanceTimersByTimeAsync(5 * MIN);
    await svc.settled();
    expect(stored).toHaveLength(1);

    current['autosave.changesEnabled'] = true;
    current['autosave.changes'] = 5;
    svc.reload();
    for (let i = 0; i < 5; i++) svc.noteChange();
    await svc.settled();
    expect(stored).toHaveLength(2);
  });

  it('takes nothing while the master toggle is off, and again once it is on', async () => {
    const { svc, current, stored } = service({
      'autosave.enabled': false,
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
    });
    for (let i = 0; i < 10; i++) svc.noteChange();
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    await svc.settled();
    expect(stored).toEqual([]);

    current['autosave.enabled'] = true;
    svc.reload();
    svc.noteChange(); // the count kept going while off, so the threshold is already passed
    await svc.settled();
    expect(stored).toHaveLength(1);
  });

  it('stop() ends the timer', async () => {
    const { svc, stored } = service({ 'autosave.onlyIfChanged': false });
    svc.stop();
    await vi.advanceTimersByTimeAsync(24 * 60 * MIN);
    expect(stored).toEqual([]);
  });

  it('logs a failed copy and never throws', async () => {
    const { svc, stored, failNext, warn } = service({
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
    });
    failNext.value = true;
    for (let i = 0; i < 5; i++) svc.noteChange();
    await svc.settled();
    expect(stored).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    // The next one works.
    for (let i = 0; i < 5; i++) svc.noteChange();
    await svc.settled();
    expect(stored).toHaveLength(1);
  });
});

describe('Auto-save retention', () => {
  it('keeps the newest N Auto-saves of a show and nothing else is pruned', async () => {
    const { svc, stored, catalog } = service({
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
      'autosave.keep': 5,
    });
    const other = { show: { id: SHOW } } as never;
    await catalog.snapshots.create(other, 'Manual', 'manual');
    await catalog.snapshots.create(other, 'Before service', 'auto', 'service');
    await catalog.snapshots.create(other, 'Before import', 'auto', 'import');
    await catalog.snapshots.create(other, 'Before restoring', 'auto', 'restore');
    await catalog.snapshots.create(
      { show: { id: 'show-2' } } as never,
      'Other show',
      'auto',
      'auto',
    );
    for (let i = 0; i < 8; i++) {
      for (let c = 0; c < 5; c++) svc.noteChange();
      await svc.settled();
    }
    const autos = stored.filter((s) => s.reason === 'auto' && s.showId === SHOW);
    expect(autos).toHaveLength(5);
    expect(stored.filter((s) => s.reason !== 'auto' || s.showId !== SHOW)).toHaveLength(5);
    expect(stored.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        'Manual',
        'Before service',
        'Before import',
        'Before restoring',
        'Other show',
      ]),
    );
  });
});

// ---- the real server: what counts as a change ---------------------------------------------------

describe('Auto-save counting (real server)', () => {
  async function setup() {
    const h = await harness();
    const { autoSave } = h.server.services;
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Sunday' });
    autoSave.reset();
    return { h, autoSave, list };
  }
  const settings = (h: Harness, patch: Record<string, unknown>) => h.ok('settings.update', patch);

  it('counts each edit of the open show or its venue once', async () => {
    const { h, autoSave, list } = await setup();
    await h.ok<CueRecord>('cue.create', { cuelistId: list.id });
    expect(autoSave.changes).toBe(1);
    await h.ok('group.create', { name: 'Front', fixtureIds: [] });
    expect(autoSave.changes).toBe(2);
    await h.ok('cuelist.create', { name: 'Second' });
    expect(autoSave.changes).toBe(3);
    await h.ok('show.rename', { showId: h.show.id, name: 'Renamed' });
    await h.ok('venue.rename', { venueId: h.venue.id, name: 'Renamed hall' });
    expect(autoSave.changes).toBe(5);
  });

  it('counts venue edits (the 2D plan) and published layouts, not personal layouts', async () => {
    const { h, autoSave } = await setup();
    await h.ok('venue.setPlan', { gridM: 2 });
    expect(autoSave.changes).toBe(1);
    const payload = { version: 1, tree: null };
    const mine = await h.ok<{ id: string }>('layout.save', { name: 'Mine', payload });
    expect(autoSave.changes).toBe(1); // a personal layout is not a show edit
    await h.ok('layout.publish', { layoutId: mine.id, role: 'operator' });
    expect(autoSave.changes).toBe(2);
    await h.ok('layout.unpublish', { role: 'operator' });
    expect(autoSave.changes).toBe(3);
  });

  it('counts undo and redo', async () => {
    const { h, autoSave, list } = await setup();
    await h.ok('cue.create', { cuelistId: list.id });
    expect(autoSave.changes).toBe(1);
    await h.ok('undo', {});
    expect(autoSave.changes).toBe(2);
    await h.ok('redo', {});
    expect(autoSave.changes).toBe(3);
  });

  it('does not count playback, programmer values, selection, reads or failed calls', async () => {
    const { h, autoSave, list } = await setup();
    await h.ok('cue.create', { cuelistId: list.id });
    autoSave.reset();
    await h.ok('cuelist.go', { cuelistId: list.id });
    await h.ok('master.grand.set', { level: 0.5 });
    await h.ok('master.blackout.toggle', {});
    await h.ok('selection.clear', {});
    await h.ok('programmer.clear', {});
    await h.get('/cuelists');
    // A call that fails changes nothing.
    const failed = await h.run('cue.create', { cuelistId: '00000000-0000-4000-8000-000000000000' });
    expect(failed.status).not.toBe(200);
    expect(autoSave.changes).toBe(0);
  });

  it('does not count a change that happens with no show open, or other shows', async () => {
    const h = await harness({ openShow: false });
    expect(h.server.services.autoSave.changes).toBe(0);
    await h.ok('show.create', { name: 'Another', venueId: h.venue.id });
    expect(h.server.services.autoSave.changes).toBe(0);
  });

  it('takes an Auto-save after N changes and applies the settings changes live', async () => {
    const { h, autoSave, list } = await setup();
    await settings(h, { 'autosave.changesEnabled': true, 'autosave.changes': 5 });
    for (let i = 0; i < 4; i++) await h.ok('cue.create', { cuelistId: list.id });
    await autoSave.settled();
    const snaps = async () =>
      (await h.get<Snapshot[]>(`/shows/${h.show.id}/snapshots`)).body.filter(
        (s) => s.reason === 'auto',
      );
    expect(await snaps()).toEqual([]);
    await h.ok('cue.create', { cuelistId: list.id });
    await autoSave.settled();
    const [snap] = await snaps();
    expect(snap).toMatchObject({ kind: 'auto', reason: 'auto' });
    expect(snap?.name).toMatch(/^Auto-save · /);
    // Open Shows panels hear about it like any other new snapshot.
    expect(
      h.events.some((e) => e.entity === 'snapshot' && e.op === 'create' && e.ids[0] === snap?.id),
    ).toBe(true);
    expect(autoSave.changes).toBe(0);

    // Master toggle off: more than enough changes, no Auto-save.
    await settings(h, { 'autosave.enabled': false });
    for (let i = 0; i < 6; i++) await h.ok('cue.create', { cuelistId: list.id });
    await autoSave.settled();
    expect(await snaps()).toHaveLength(1);
  });

  it('a manual snapshot resets the counter', async () => {
    const { h, autoSave, list } = await setup();
    await h.ok('cue.create', { cuelistId: list.id });
    await h.ok('cue.create', { cuelistId: list.id });
    expect(autoSave.changes).toBe(2);
    await h.ok('snapshot.create', { name: 'Mine' });
    expect(autoSave.changes).toBe(0);
  });

  it('prunes only Auto-saves, in real files', async () => {
    const { h, autoSave, list } = await setup();
    await settings(h, {
      'autosave.changesEnabled': true,
      'autosave.changes': 5,
      'autosave.keep': 5,
    });
    await h.ok('snapshot.create', { name: 'Mine' });
    for (let round = 0; round < 7; round++) {
      h.clock.now += MIN;
      for (let i = 0; i < 5; i++) await h.ok('cue.create', { cuelistId: list.id });
      await autoSave.settled();
    }
    const all = (await h.get<Snapshot[]>(`/shows/${h.show.id}/snapshots`)).body;
    expect(all.filter((s) => s.reason === 'auto')).toHaveLength(5);
    expect(all.filter((s) => s.kind === 'manual')).toHaveLength(1);
  });
});

describe('Auto-save settings validation', () => {
  it.each([
    [{ 'autosave.intervalMinutes': 4 }],
    [{ 'autosave.intervalMinutes': 1441 }],
    [{ 'autosave.intervalMinutes': 10.5 }],
    [{ 'autosave.changes': 4 }],
    [{ 'autosave.changes': 10_001 }],
    [{ 'autosave.keep': 4 }],
    [{ 'autosave.keep': 501 }],
    [{ 'autosave.enabled': 'yes' }],
  ])('rejects %j', async (body) => {
    const h = await harness();
    const res = await h.run('settings.update', body);
    expect(res.status).toBe(400);
  });

  it('accepts the limits and stores them', async () => {
    const h = await harness();
    await h.ok('settings.update', {
      'autosave.intervalMinutes': 5,
      'autosave.changes': 10_000,
      'autosave.keep': 500,
    });
    await h.ok('settings.update', {
      'autosave.intervalMinutes': 1440,
      'autosave.changes': 5,
      'autosave.keep': 5,
    });
    expect(h.server.services.system.settings.get('autosave.keep')).toBe(5);
  });

  it('only an Admin can change them', async () => {
    const h = await harness();
    const res = await h.run(
      'settings.update',
      { 'autosave.enabled': false },
      { cookie: h.operator.cookie },
    );
    expect(res.status).toBe(403);
  });
});

// ---- the restore point options ------------------------------------------------------------------

describe('Restore point settings', () => {
  const HOUR = 60 * MIN;
  const autoOf = async (h: Harness, reason: string) => {
    await h.server.services.restorePoints.settled();
    const all = (await h.get<Snapshot[]>(`/shows/${h.show.id}/snapshots`)).body;
    return all.filter((s) => s.kind === 'auto' && s.reason === reason);
  };
  const cuelist = (h: Harness) => h.ok<CuelistRecord>('cuelist.create', { name: 'Sunday' });

  it('Show Lock takes a restore point only if something changed (the default)', async () => {
    const h = await harness();
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toEqual([]); // nothing changed since the show was opened
    await h.ok('show.unlock', {});

    await cuelist(h);
    h.clock.now += HOUR;
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toHaveLength(1);
    // That snapshot reset the counter: locking again with no edits takes none.
    expect(h.server.services.autoSave.changes).toBe(0);
    await h.ok('show.unlock', {});
    h.clock.now += HOUR;
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toHaveLength(1);
  });

  it('a snapshot of any kind resets the count used by Show Lock', async () => {
    const h = await harness();
    await cuelist(h);
    await h.ok('snapshot.create', { name: 'Mine' });
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toEqual([]);
  });

  it('Show Lock takes one without a change when "only if changed" is off', async () => {
    const h = await harness();
    await h.ok('settings.update', { 'restorePoints.showLock.onlyIfChanged': false });
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toHaveLength(1);
  });

  it('Show Lock takes none when its option is off', async () => {
    const h = await harness();
    await h.ok('settings.update', {
      'restorePoints.showLock.enabled': false,
      'restorePoints.showLock.onlyIfChanged': false,
    });
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toEqual([]);
  });

  it('the start of a service can be turned off, and counts its own idle hours', async () => {
    const h = await harness();
    const list = await cuelist(h);
    await h.ok('cue.create', { cuelistId: list.id });
    await h.ok('settings.update', { 'restorePoints.service.enabled': false });
    h.clock.now += 5 * HOUR;
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toEqual([]);

    await h.ok('settings.update', {
      'restorePoints.service.enabled': true,
      'restorePoints.service.idleHours': 1,
    });
    h.clock.now += 61 * MIN; // more than the 1 hour, less than the default 2
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(1);

    h.clock.now += 59 * MIN; // not idle long enough
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(1);

    await h.ok('settings.update', { 'restorePoints.service.idleHours': 24 });
    h.clock.now += 23 * HOUR;
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(1);
    h.clock.now += 24 * HOUR;
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect(await autoOf(h, 'service')).toHaveLength(2);
  });

  it('the restore point before a Planning Center import can be turned off', async () => {
    const h = await harness();
    const { restorePoints } = h.server.services;
    await h.ok('settings.update', { 'restorePoints.pco.enabled': false });
    expect(await restorePoints.beforeImport()).toBeNull();
    expect(await autoOf(h, 'import')).toEqual([]);
    await h.ok('settings.update', { 'restorePoints.pco.enabled': true });
    expect(await restorePoints.beforeImport()).not.toBeNull();
    expect(await autoOf(h, 'import')).toHaveLength(1);
  });

  it('validates the idle hours (1 to 24)', async () => {
    const h = await harness();
    for (const value of [0, 25, 1.5]) {
      const res = await h.run('settings.update', { 'restorePoints.service.idleHours': value });
      expect(res.status).toBe(400);
    }
    await h.ok('settings.update', { 'restorePoints.service.idleHours': 1 });
    await h.ok('settings.update', { 'restorePoints.service.idleHours': 24 });
  });

  it('the Auto-save master toggle does not switch restore points off', async () => {
    const h = await harness();
    await h.ok('settings.update', { 'autosave.enabled': false });
    await cuelist(h);
    await h.ok('show.lock', {});
    expect(await autoOf(h, 'service')).toHaveLength(1);
  });
});
