import type { JsonPatchOp, ShowChangeEvent } from '@beacon/core';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import {
  applyFixtureChange,
  applyMovesToFixtures,
  applyPatchOps,
  rigKeys,
  syncRigCache,
} from '../src/lib/rig-cache.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const profile = makeProfile();
const actor = { kind: 'user', id: 'u', displayName: 'Sarah', via: 'ui' } as const;

function event(overrides: Partial<ShowChangeEvent>): ShowChangeEvent {
  return {
    entity: 'fixture',
    op: 'update',
    ids: [],
    patch: [],
    actor,
    ...overrides,
  };
}

describe('applyPatchOps', () => {
  it('applies replace, add and remove without touching the input', () => {
    const doc = { position: { x: 1, y: 2 }, tags: ['a', 'b'], notes: 'n' };
    const ops: JsonPatchOp[] = [
      { op: 'replace', path: '/position/x', value: 9 },
      { op: 'add', path: '/tags/-', value: 'c' },
      { op: 'remove', path: '/notes' },
    ];
    expect(applyPatchOps(doc, ops)).toEqual({ position: { x: 9, y: 2 }, tags: ['a', 'b', 'c'] });
    expect(doc.position.x).toBe(1);
  });

  it('gives up (null) on unsupported or dangling operations', () => {
    expect(applyPatchOps({}, [{ op: 'move', from: '/a', path: '/b' }])).toBeNull();
    expect(applyPatchOps({}, [{ op: 'replace', path: '/a/b', value: 1 }])).toBeNull();
  });
});

describe('applyFixtureChange', () => {
  const a = makeFixture(profile, 1);
  const b = makeFixture(profile, 2);

  it('applies a drag (replace /position/x) to the cached fixture only', () => {
    const next = applyFixtureChange([a, b], {
      op: 'update',
      ids: [a.id],
      patch: [{ op: 'replace', path: '/position/x', value: 7.5 }],
    });
    expect(next?.[0]?.position.x).toBe(7.5);
    expect(next?.[1]).toBe(b);
  });

  it('applies one patch to every listed id (a bulk edit)', () => {
    const next = applyFixtureChange([a, b], {
      op: 'update',
      ids: [a.id, b.id],
      patch: [{ op: 'replace', path: '/invertPan', value: true }],
    });
    expect(next?.map((f) => f.invertPan)).toEqual([true, true]);
  });

  it('asks for a refetch on an empty patch (large bulk) or unknown ids', () => {
    expect(applyFixtureChange([a, b], { op: 'update', ids: [a.id, b.id], patch: [] })).toBeNull();
    expect(
      applyFixtureChange([a], {
        op: 'update',
        ids: ['missing'],
        patch: [{ op: 'replace', path: '/name', value: 'x' }],
      }),
    ).toBeNull();
  });

  it('handles create and delete, keeping the list sorted by number', () => {
    const c = makeFixture(profile, 3);
    const created = applyFixtureChange([a, b], {
      op: 'create',
      ids: [c.id],
      patch: [{ op: 'add', path: '', value: JSON.parse(JSON.stringify(c)) as never }],
    });
    expect(created?.map((f) => f.number)).toEqual([1, 2, 3]);
    expect(applyFixtureChange([a, b], { op: 'delete', ids: [a.id], patch: [] })).toEqual([b]);
  });

  it('re-sorts after a renumber', () => {
    const next = applyFixtureChange([a, b], {
      op: 'update',
      ids: [a.id],
      patch: [{ op: 'replace', path: '/number', value: 5 }],
    });
    expect(next?.map((f) => f.id)).toEqual([b.id, a.id]);
  });
});

describe('applyMovesToFixtures', () => {
  it('merges partial vectors', () => {
    const a = makeFixture(profile, 1, { rotation: { x: 0, y: 0, z: 30 } });
    const [moved] = applyMovesToFixtures(
      [a],
      [{ id: a.id, position: { x: 4 }, rotation: { z: 90 } }],
    );
    expect(moved?.position).toEqual({ x: 4, y: 2, z: 5 });
    expect(moved?.rotation).toEqual({ x: 0, y: 0, z: 90 });
  });
});

describe('syncRigCache', () => {
  it('patches fixtures in the cache and invalidates when it cannot', () => {
    const qc = new QueryClient();
    const a = makeFixture(profile, 1);
    qc.setQueryData(rigKeys.fixtures, [a]);
    syncRigCache(
      qc,
      event({ ids: [a.id], patch: [{ op: 'replace', path: '/position/y', value: 3.25 }] }),
    );
    expect(qc.getQueryData<(typeof a)[]>(rigKeys.fixtures)?.[0]?.position.y).toBe(3.25);
    expect(qc.getQueryState(rigKeys.fixtures)?.isInvalidated).toBe(false);

    syncRigCache(qc, event({ ids: [a.id], patch: [] }));
    expect(qc.getQueryState(rigKeys.fixtures)?.isInvalidated).toBe(true);
  });

  it('refetches profiles and the plan on their changes', () => {
    const qc = new QueryClient();
    qc.setQueryData(rigKeys.profiles, []);
    qc.setQueryData(rigKeys.plan, {});
    syncRigCache(qc, event({ entity: 'profile', ids: ['p'] }));
    syncRigCache(qc, event({ entity: 'plan', ids: ['v'] }));
    expect(qc.getQueryState(rigKeys.profiles)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(rigKeys.plan)?.isInvalidated).toBe(true);
  });
});
