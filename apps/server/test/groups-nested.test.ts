import { join } from 'node:path';
import type { Group, ProgrammerState } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { VENUE_MIGRATIONS } from '../src/db/migrations.js';
import { openDatabase } from '../src/db/migrate.js';
import { disposeAll, makeTempDir } from './helpers.js';
import { mcpClient, mcpRig, okTool } from './mcp-helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

async function rig() {
  const h = await harness();
  const fixtures = await addFixtures(h, rgbwPar(), { count: 6, universe: 1, startAddress: 1 }, 1);
  return { h, ids: fixtures.map((f): string => f.id) };
}

const groups = async (h: Harness): Promise<Group[]> => (await h.get<Group[]>('/groups')).body;
const fx = (...ids: (string | undefined)[]) => ids.map((fixtureId) => ({ fixtureId }));

/** Two groups: `child` (fixtures 2, 3) nested in `parent` (fixture 0, then child, then 1). */
async function nested() {
  const { h, ids } = await rig();
  const child = await h.ok<Group>('group.create', { name: 'Child', fixtureIds: [ids[2], ids[3]] });
  const parent = await h.ok<Group>('group.create', {
    name: 'Parent',
    members: [{ fixtureId: ids[0] }, { groupId: child.id }, { fixtureId: ids[1] }],
  });
  return { h, ids, child, parent };
}

describe('nested groups', () => {
  it('stores groups as members and keeps the member order', async () => {
    const { h, ids, child, parent } = await nested();
    expect(child.members).toEqual(fx(ids[2], ids[3]));
    expect(parent.members).toEqual([
      { fixtureId: ids[0] },
      { groupId: child.id },
      { fixtureId: ids[1] },
    ]);
    // fixtureIds is still accepted as a shorthand, and replaces all members.
    const flat = await h.ok<Group>('group.update', { groupId: parent.id, fixtureIds: [ids[5]] });
    expect(flat.members).toEqual(fx(ids[5]));
  });

  it('refuses both fixtureIds and members, unknown groups and unknown fixtures', async () => {
    const { h, ids } = await rig();
    const both = await h.run('group.create', {
      fixtureIds: [ids[0]],
      members: [{ fixtureId: ids[1] }],
    });
    expect(both.status).toBe(400);
    const missingGroup = await h.run('group.create', {
      members: [{ groupId: crypto.randomUUID() }],
    });
    expect(missingGroup.status).toBe(404);
    const missingFixture = await h.run('group.create', {
      members: [{ fixtureId: crypto.randomUUID() }],
    });
    expect(missingFixture.status).toBe(404);
    const twice = await h.run('group.create', { members: fx(ids[0], ids[0]) });
    expect(twice.status).toBe(400);
    expect(await groups(h)).toEqual([]);
  });

  it('refuses a group that contains itself, directly or through another group', async () => {
    const { h, ids, child, parent } = await nested();
    const before = await groups(h);
    // itself
    const self = await h.run('group.update', {
      groupId: parent.id,
      members: [{ groupId: parent.id }],
    });
    expect(self.status).toBe(400);
    // the parent into its own child (indirect loop)
    const loop = await h.run('group.update', {
      groupId: child.id,
      members: [{ fixtureId: ids[2] }, { groupId: parent.id }],
    });
    expect(loop.status).toBe(400);
    // a deeper loop: grandchild -> parent
    const grand = await h.ok<Group>('group.create', {
      name: 'Grand',
      members: [{ fixtureId: ids[4] }],
    });
    await h.ok('group.update', {
      groupId: child.id,
      members: [{ fixtureId: ids[2] }, { groupId: grand.id }],
    });
    const deep = await h.run('group.update', {
      groupId: grand.id,
      members: [{ groupId: parent.id }],
    });
    expect(deep.status).toBe(400);
    // nothing changed by the refused calls
    const after = await groups(h);
    expect(after.find((g) => g.id === grand.id)?.members).toEqual(fx(ids[4]));
    expect(before.find((g) => g.id === parent.id)).toEqual(after.find((g) => g.id === parent.id));
  });

  it('selecting a group selects its fixtures depth first, once each', async () => {
    const { h, ids, child, parent } = await nested();
    const set = await h.ok<{ selection: string[] }>('selection.set', { groupIds: [parent.id] });
    expect(set.selection).toEqual([ids[0], ids[2], ids[3], ids[1]]);
    // A fixture that is in both groups is listed once, at its first place.
    await h.ok('group.update', {
      groupId: parent.id,
      members: [{ fixtureId: ids[3] }, { groupId: child.id }, { fixtureId: ids[0] }],
    });
    const again = await h.ok<{ selection: string[] }>('selection.set', { groupIds: [parent.id] });
    expect(again.selection).toEqual([ids[3], ids[2], ids[0]]);
  });

  it('an effect on a nested group is compiled in the resolved order', async () => {
    const { h, ids, parent } = await nested();
    await h.ok('selection.set', { fixtureIds: [ids[0]] });
    await h.ok('programmer.setEffect', {
      effect: {
        id: crypto.randomUUID(),
        name: 'Pulse',
        targets: { groupId: parent.id },
        kind: 'waveform',
        attributes: ['Dimmer'],
        waveform: 'sine',
        rate: { mode: 'hz', hz: 1 },
        size: 0.5,
        phase: { start: 0, spreadDeg: 270 },
      },
    });
    const state = (
      await h.get<ProgrammerState & { programEffects: { slotKeys: string[] }[] }>('/programmer')
    ).body;
    const order = state.programEffects[0]?.slotKeys.map((key) => key.split('/')[0]);
    expect(order).toEqual([ids[0], ids[2], ids[3], ids[1]]);
  });

  it('deleting a group removes it from its parents without deleting them, in one undo step', async () => {
    const { h, ids, child, parent } = await nested();
    h.clock.now += 5000;
    await h.ok('group.delete', { groupId: child.id });
    const left = await groups(h);
    expect(left.map((g) => g.name)).toEqual(['Parent']);
    expect(left[0]?.members).toEqual(fx(ids[0], ids[1]));
    await h.ok('undo');
    const back = await groups(h);
    expect(back.map((g) => g.name)).toEqual(['Child', 'Parent']);
    expect(back.find((g) => g.id === parent.id)?.members).toContainEqual({ groupId: child.id });
  });

  it('deleting a fixture removes it from nested groups too', async () => {
    const { h, ids, child } = await nested();
    await h.ok('fixture.delete', { ids: [ids[2]] });
    expect((await groups(h)).find((g) => g.id === child.id)?.members).toEqual(fx(ids[3]));
  });

  it('record overwrites all members and keeps the plan icon', async () => {
    const { h, ids, parent } = await nested();
    await h.ok('group.iconPlace', { groupId: parent.id, x: 1, y: 2 });
    const out = await h.ok<{ group: Group }>('group.record', {
      groupId: parent.id,
      fixtureIds: [ids[4]],
    });
    expect(out.group.members).toEqual(fx(ids[4]));
    expect(out.group.planIcon).toEqual({ x: 1, y: 2 });
  });
});

describe('duplicating a group', () => {
  it('copies members and color to the next free number, off the plan, in one undo step', async () => {
    const { h, ids, child, parent } = await nested();
    await h.ok('group.update', { groupId: parent.id, color: '#336699' });
    await h.ok('group.iconPlace', { groupId: parent.id, x: 2, y: 3 });
    const before = await groups(h);
    const copy = await h.ok<Group>('group.duplicate', { groupId: parent.id });
    expect(copy.id).not.toBe(parent.id);
    expect(copy.name).toBe('Parent copy');
    expect(copy.number).toBe(Math.max(...before.map((g) => g.number)) + 1);
    expect(copy.color).toBe('#336699');
    expect(copy.members).toEqual([
      { fixtureId: ids[0] },
      { groupId: child.id },
      { fixtureId: ids[1] },
    ]);
    expect(copy.planIcon).toBeUndefined();
    // The original keeps its icon.
    expect((await groups(h)).find((g) => g.id === parent.id)?.planIcon).toEqual({ x: 2, y: 3 });
    await h.ok('undo');
    expect(await groups(h)).toEqual(before);
    await h.ok('redo');
    expect((await groups(h)).find((g) => g.id === copy.id)?.name).toBe('Parent copy');
  });

  it('takes a name, fills a gap in the numbers, and refuses unknown groups and missing rights', async () => {
    const { h, child, parent } = await nested();
    const named = await h.ok<Group>('group.duplicate', { groupId: child.id, name: 'Wash' });
    expect(named.name).toBe('Wash');
    await h.ok('group.update', { groupId: named.id, number: 7 });
    // The lowest free number is used again.
    const next = await h.ok<Group>('group.duplicate', { groupId: parent.id });
    expect(next.number).toBe(3);
    expect((await h.run('group.duplicate', { groupId: crypto.randomUUID() })).status).toBe(404);
    const op = { cookie: h.operator.cookie };
    expect((await h.run('group.duplicate', { groupId: parent.id }, op)).status).toBe(403);
    const prog = { cookie: h.programmer.cookie };
    expect((await h.run('group.duplicate', { groupId: parent.id }, prog)).status).toBe(200);
  });
});

describe('group icons on the plan', () => {
  it('places, moves and removes an icon, each undoable', async () => {
    const { h, parent } = await nested();
    h.clock.now += 5000;
    expect(parent.planIcon).toBeUndefined();
    const placed = await h.ok<Group>('group.iconPlace', { groupId: parent.id, x: -3, y: 4.5 });
    expect(placed.planIcon).toEqual({ x: -3, y: 4.5 });
    h.clock.now += 5000;
    await h.ok('group.iconMove', { moves: [{ groupId: parent.id, x: 1, y: 2 }] });
    expect((await groups(h)).find((g) => g.id === parent.id)?.planIcon).toEqual({ x: 1, y: 2 });
    h.clock.now += 5000;
    await h.ok('group.iconRemove', { groupIds: [parent.id] });
    expect((await groups(h)).find((g) => g.id === parent.id)?.planIcon).toBeUndefined();
    await h.ok('undo');
    expect((await groups(h)).find((g) => g.id === parent.id)?.planIcon).toEqual({ x: 1, y: 2 });
    await h.ok('undo');
    expect((await groups(h)).find((g) => g.id === parent.id)?.planIcon).toEqual({ x: -3, y: 4.5 });
    await h.ok('undo');
    expect((await groups(h)).find((g) => g.id === parent.id)?.planIcon).toBeUndefined();
    await h.ok('redo');
    expect((await groups(h)).find((g) => g.id === parent.id)?.planIcon).toEqual({ x: -3, y: 4.5 });
  });

  it('merges the moves of a drag into one undo step', async () => {
    const { h, child, parent } = await nested();
    await h.ok('group.iconPlace', { groupId: parent.id, x: 0, y: 0 });
    await h.ok('group.iconPlace', { groupId: child.id, x: 5, y: 5 });
    h.clock.now += 5000;
    const move = (x: number) => ({
      moves: [
        { groupId: parent.id, x, y: 0 },
        { groupId: child.id, x: 5 + x, y: 5 },
      ],
    });
    await h.ok('group.iconMove', move(1));
    await h.ok('group.iconMove', move(2));
    await h.ok('group.iconMove', move(3));
    await h.ok('undo');
    const now = await groups(h);
    expect(now.find((g) => g.id === parent.id)?.planIcon).toEqual({ x: 0, y: 0 });
    expect(now.find((g) => g.id === child.id)?.planIcon).toEqual({ x: 5, y: 5 });
  });

  it('never touches the fixtures or the members', async () => {
    const { h, ids, parent } = await nested();
    const fixturesBefore = await h.fixtures();
    await h.ok('group.iconPlace', { groupId: parent.id, x: 9, y: 9 });
    await h.ok('group.iconMove', { moves: [{ groupId: parent.id, x: 8, y: 8 }] });
    expect(await h.fixtures()).toEqual(fixturesBefore);
    expect((await groups(h)).find((g) => g.id === parent.id)?.members).toHaveLength(3);
    expect(ids).toHaveLength(6);
  });

  it('refuses to move an icon that is not on the plan, and unknown groups', async () => {
    const { h, parent } = await nested();
    expect(
      (await h.run('group.iconMove', { moves: [{ groupId: parent.id, x: 1, y: 1 }] })).status,
    ).toBe(404);
    expect(
      (await h.run('group.iconPlace', { groupId: crypto.randomUUID(), x: 1, y: 1 })).status,
    ).toBe(404);
    expect((await h.run('group.iconRemove', { groupIds: [crypto.randomUUID()] })).status).toBe(404);
    // Removing an icon that is not there is a quiet no-op.
    expect((await h.run('group.iconRemove', { groupIds: [parent.id] })).status).toBe(200);
  });

  it('icon placement needs patch.edit; group content needs program.edit', async () => {
    const { h, parent } = await nested();
    const prog = { cookie: h.programmer.cookie };
    const op = { cookie: h.operator.cookie };
    expect((await h.run('group.iconPlace', { groupId: parent.id, x: 0, y: 0 }, prog)).status).toBe(
      403,
    );
    expect((await h.run('group.iconPlace', { groupId: parent.id, x: 0, y: 0 }, op)).status).toBe(
      403,
    );
    await h.ok('group.iconPlace', { groupId: parent.id, x: 0, y: 0 });
    expect(
      (await h.run('group.iconMove', { moves: [{ groupId: parent.id, x: 1, y: 0 }] }, prog)).status,
    ).toBe(403);
    expect((await h.run('group.iconRemove', { groupIds: [parent.id] }, prog)).status).toBe(403);
    // A Programmer can still rename and recolor the group (program.edit), keeping the icon.
    const renamed = await h.run<Group>('group.update', { groupId: parent.id, name: 'Zone' }, prog);
    expect(renamed.status).toBe(200);
    expect(renamed.body.planIcon).toEqual({ x: 0, y: 0 });
    expect((await h.run('group.update', { groupId: parent.id, name: 'No' }, op)).status).toBe(403);
  });
});

describe('groups migration (version 8)', () => {
  it('turns fixtureIds into members in the same order and leaves other fields alone', () => {
    const dir = makeTempDir();
    const path = join(dir, 'venue.sqlite');
    const options = { kind: 'venue' as const, backupDir: join(dir, 'backups') };
    const old = openDatabase(path, { ...options, migrations: VENUE_MIGRATIONS.slice(0, 7) });
    const insert = old.db.prepare('INSERT INTO groups (id, data) VALUES (?, ?)');
    insert.run(
      'g1',
      JSON.stringify({
        id: 'g1',
        number: 1,
        name: 'Wash',
        color: '#112233',
        fixtureIds: ['b', 'a'],
      }),
    );
    insert.run('g2', JSON.stringify({ id: 'g2', number: 2, name: 'Empty', fixtureIds: [] }));
    old.db.close();

    const upgraded = openDatabase(path, { ...options, migrations: VENUE_MIGRATIONS });
    expect(upgraded.migration).toMatchObject({ from: 7, to: VENUE_MIGRATIONS.at(-1)?.version });
    const rows = upgraded.db.prepare('SELECT id, data FROM groups ORDER BY number').all() as {
      id: string;
      data: string;
    }[];
    expect(rows.map((r) => JSON.parse(r.data) as unknown)).toEqual([
      {
        id: 'g1',
        number: 1,
        name: 'Wash',
        color: '#112233',
        members: [{ fixtureId: 'b' }, { fixtureId: 'a' }],
      },
      { id: 'g2', number: 2, name: 'Empty', members: [] },
    ]);
    upgraded.db.close();
  });
});

describe('MCP with nested groups', () => {
  it('a group of groups is a target, and describe_rig and find_fixtures count the nested fixtures', async () => {
    const rig = await mcpRig();
    const { h, groups: g } = rig;
    await h.ok('group.create', {
      name: 'Everything',
      members: [{ groupId: g.front.id }, { groupId: g.back.id }],
    });
    const ai = await mcpClient(rig, { role: 'programmer' }, 'Claude');

    const look = await okTool<{ lines: string[] }>(ai, 'create_look', {
      targets: ['Everything'],
      intensity: 50,
    });
    expect(look.data.lines.join(' ')).toMatch(/Everything \(101–108, 201–204\)/);

    const described = await okTool<{ groups: { name: string; fixtureCount?: number }[] }>(
      ai,
      'describe_rig',
      { detail: 'summary' },
    );
    expect(described.text).toMatch(/Everything \(group 3\): fixtures 101–108, 201–204/);
    expect(described.data.groups.map((x) => x.name)).toContain('Everything');

    const found = await okTool<{ fixtures: { number: number; groups: string[] }[] }>(
      ai,
      'find_fixtures',
      { group: 'Everything' },
    );
    expect(found.data.fixtures).toHaveLength(12);
    expect(found.data.fixtures.find((f) => f.number === 101)?.groups).toEqual([
      'Front wash',
      'Everything',
    ]);
  });
});
