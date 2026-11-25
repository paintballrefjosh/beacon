import { describe, expect, it } from 'vitest';
import {
  defaultNameTemplate,
  effectiveTemplate,
  placementProblem,
  previewAddFixtures,
  renderNameTemplate,
} from '../src/lib/add-fixtures.js';

const base = {
  count: 3,
  footprint: 8,
  startNumber: 101,
  numberStep: 1,
  nameTemplate: 'Wash {n}',
  universe: 1 as number | null,
  address: 1 as number | null,
  gap: 0,
  wrapUniverses: true,
};

describe('name templates', () => {
  it('fills {n} and {i}', () => {
    expect(renderNameTemplate('Wash {n} (#{i})', 105, 4)).toBe('Wash 105 (#5)');
    expect(defaultNameTemplate('SlimPAR')).toBe('SlimPAR {n}');
  });

  it('appends the number when several fixtures would share one name', () => {
    expect(effectiveTemplate('Wash', 3)).toBe('Wash {n}');
    expect(effectiveTemplate('Wash', 1)).toBe('Wash');
    expect(effectiveTemplate('Wash {i}', 3)).toBe('Wash {i}');
  });
});

describe('previewAddFixtures', () => {
  it('numbers, names and addresses a batch one after another', () => {
    const preview = previewAddFixtures(base);
    expect(preview.ok).toBe(true);
    expect(
      preview.items.map((i) => [i.number, i.name, i.universe, i.address, i.endAddress]),
    ).toEqual([
      [101, 'Wash 101', 1, 1, 8],
      [102, 'Wash 102', 1, 9, 16],
      [103, 'Wash 103', 1, 17, 24],
    ]);
  });

  it('continues in the next universe and reports which fixtures wrapped', () => {
    const preview = previewAddFixtures({ ...base, count: 4, footprint: 200, address: 1 });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.items.map((i) => [i.universe, i.address])).toEqual([
      [1, 1],
      [1, 201],
      [2, 1],
      [2, 201],
    ]);
    expect(preview.wraps).toEqual([2]);
    expect(preview.items[2]?.wrapped).toBe(true);
  });

  it('honours the gap between fixtures', () => {
    const preview = previewAddFixtures({ ...base, count: 2, footprint: 4, gap: 2 });
    expect(preview.items.map((i) => i.address)).toEqual([1, 7]);
  });

  it('leaves fixtures unpatched when no address is given', () => {
    const preview = previewAddFixtures({ ...base, universe: null, address: null });
    expect(preview.ok).toBe(true);
    expect(preview.items.every((i) => i.universe === null && i.address === null)).toBe(true);
  });

  it('fails clearly when a batch cannot fit without wrapping', () => {
    const preview = previewAddFixtures({ ...base, count: 3, footprint: 300, wrapUniverses: false });
    expect(preview.ok).toBe(false);
  });
});

describe('placementProblem', () => {
  const span = (number: number, start: number, end: number) => ({
    number,
    name: `Mover ${number}`,
    universe: 1,
    start,
    end,
  });
  const check = (over: Partial<Parameters<typeof placementProblem>[0]> & { address: number }) => {
    const count = over.count ?? 3;
    const footprint = over.footprint ?? 12;
    const gap = over.gap ?? 0;
    const wrap = over.wrap ?? false;
    const preview = previewAddFixtures({
      ...base,
      count,
      footprint,
      gap,
      universe: 1,
      address: over.address,
      wrapUniverses: wrap,
    });
    return placementProblem({
      preview,
      existing: over.existing ?? [],
      count,
      footprint,
      gap,
      universe: 1,
      address: over.address,
      wrap,
    });
  };

  it('is fine when the whole range is free', () => {
    expect(check({ address: 1, existing: [span(1, 40, 52)] })).toBeNull();
  });

  it('finds an overlap at the start of the range', () => {
    const problem = check({ address: 1, existing: [span(1, 1, 36)] });
    expect(problem).toMatchObject({ kind: 'overlap', universe: 1, from: 1, to: 36, usedFrom: 1 });
  });

  it('finds an overlap in the middle of a multi-fixture range, gaps included', () => {
    // Fixtures at 1-12, 13-24, 25-36: the existing one at 30-31 is under the third.
    const problem = check({ address: 1, existing: [span(5, 30, 31)] });
    expect(problem).toMatchObject({ kind: 'overlap', from: 25, to: 36, usedFrom: 30, usedTo: 31 });
    // A gap of 5 shifts the second fixture over 18-29 and the third to 35-46.
    const gapped = check({ address: 1, gap: 5, existing: [span(5, 30, 31)] });
    expect(gapped).toBeNull();
    const hit = check({ address: 1, gap: 5, existing: [span(5, 20, 20)] });
    expect(hit).toMatchObject({ kind: 'overlap', from: 18, to: 29 });
  });

  it('says how much is left when the batch runs past 512', () => {
    expect(check({ address: 490, count: 3 })).toEqual({
      kind: 'overflow',
      needed: 36,
      address: 490,
      left: 23,
      universe: 1,
    });
    expect(check({ address: 477, count: 3 })).toBeNull();
    expect(check({ address: 490, count: 3, wrap: true })).toBeNull();
  });
});
