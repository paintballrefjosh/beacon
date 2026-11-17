import { describe, expect, it } from 'vitest';
import {
  defaultNameTemplate,
  effectiveTemplate,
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
