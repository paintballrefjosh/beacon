import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GRID_COLUMNS,
  GRID_ROWS,
  addressAtPoint,
  buildCells,
  cellPosition,
  checkFootprint,
  labelAnchors,
  neighbourFixture,
  tabUniverses,
} from '../src/lib/patch-grid.js';
import {
  PATCH_DND_TYPE,
  hasPatchDrag,
  patchDragStore,
  readPatchDrag,
  writePatchDrag,
} from '../src/lib/patch-dnd.js';
import { buildRows } from '../src/lib/patch-rows.js';
import { blocksOf } from '../src/lib/patch-universe.js';
import { patchAddStore } from '../src/state/patch-add.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const profile = makeProfile(); // first mode: 3 channels

function blocks(...placements: { number: number; address: number }[]) {
  const fixtures = placements.map((p) =>
    makeFixture(profile, {
      number: p.number,
      name: `Fx ${p.number}`,
      universe: 1,
      address: p.address,
    }),
  );
  const { patched } = buildRows(fixtures, [profile], []);
  return blocksOf(patched, 1);
}

describe('grid layout math', () => {
  it('is 32 columns by 16 rows', () => {
    expect(GRID_COLUMNS * GRID_ROWS).toBe(512);
  });

  it('places an address in its row and column', () => {
    expect(cellPosition(1)).toEqual({ row: 0, col: 0 });
    expect(cellPosition(32)).toEqual({ row: 0, col: 31 });
    expect(cellPosition(33)).toEqual({ row: 1, col: 0 });
    expect(cellPosition(512)).toEqual({ row: 15, col: 31 });
  });

  it('finds the address under a point of the grid, and none outside it', () => {
    // 32 columns of 20 px with 2 px gaps: 32 * 20 + 31 * 2 = 702 wide, 16 rows: 16 * 20 + 15 * 2.
    const box = { left: 100, top: 50, width: 702, height: 350 };
    expect(addressAtPoint(105, 55, box)).toBe(1);
    expect(addressAtPoint(100 + 22 * 5 + 3, 50 + 22 * 2 + 3, box)).toBe(2 * 32 + 5 + 1);
    expect(addressAtPoint(100 + 702 - 2, 50 + 350 - 2, box)).toBe(512);
    expect(addressAtPoint(90, 60, box)).toBeNull();
    expect(addressAtPoint(300, 40, box)).toBeNull();
    expect(addressAtPoint(300, 60, { left: 0, top: 0, width: 0, height: 0 })).toBeNull();
  });
});

describe('cells of a universe', () => {
  it('paints each fixture over its footprint and leaves the rest free', () => {
    const cells = buildCells(blocks({ number: 1, address: 1 }, { number: 2, address: 10 }));
    expect(cells[0]?.block.row.number).toBe(1);
    expect(cells[2]?.block.row.number).toBe(1);
    expect(cells[3]).toBeUndefined();
    expect(cells[9]?.block.row.number).toBe(2);
    expect(cells[11]?.block.row.number).toBe(2);
    expect(cells[12]).toBeUndefined();
    expect(cells[0]?.conflict).toBe(false);
  });

  it('marks overlapping addresses as conflicts with both owners', () => {
    const list = blocks({ number: 1, address: 1 }, { number: 2, address: 3 });
    const cells = buildCells(list);
    expect(cells[1]?.conflict).toBe(false);
    expect(cells[2]?.conflict).toBe(true);
    expect(cells[2]?.owners).toHaveLength(2);
    expect(cells[3]?.conflict).toBe(false);
  });

  it('flags a fixture that runs past 512 as a conflict', () => {
    const cells = buildCells(blocks({ number: 1, address: 511 }));
    expect(cells[510]?.conflict).toBe(true);
    expect(cells[511]?.conflict).toBe(true);
  });

  it('anchors the label on the first cell of each row a fixture occupies', () => {
    const [wrapping] = blocks({ number: 1, address: 31 }); // 31-33 crosses a row end
    expect(labelAnchors(wrapping!)).toEqual([
      { address: 31, span: 2, first: true },
      { address: 33, span: 1, first: false },
    ]);
    const [single] = blocks({ number: 1, address: 5 });
    expect(labelAnchors(single!)).toEqual([{ address: 5, span: 3, first: true }]);
  });
});

describe('moving between fixtures with the arrow keys', () => {
  const list = () =>
    blocks(
      { number: 1, address: 1 },
      { number: 2, address: 10 },
      { number: 3, address: 40 }, // one row below 8..10
      { number: 4, address: 200 },
    );
  const idOf = (n: number) => list_ids[n] as string;
  let list_ids: Record<number, string> = {};
  let fixtures: ReturnType<typeof list>;

  beforeEach(() => {
    fixtures = list();
    list_ids = Object.fromEntries(fixtures.map((b) => [b.row.number, b.row.id]));
  });

  it('steps to the previous and next fixture with left and right, and stops at the ends', () => {
    expect(neighbourFixture(fixtures, idOf(2), 'ArrowRight')).toBe(idOf(3));
    expect(neighbourFixture(fixtures, idOf(2), 'ArrowLeft')).toBe(idOf(1));
    expect(neighbourFixture(fixtures, idOf(1), 'ArrowLeft')).toBe(idOf(1));
    expect(neighbourFixture(fixtures, idOf(4), 'ArrowRight')).toBe(idOf(4));
  });

  it('goes a grid row down or up with the arrows, to the fixture covering that address', () => {
    // Fixture 2 starts at 10, so one row below is address 42 (covered by fixture 3: 40-42).
    expect(neighbourFixture(fixtures, idOf(2), 'ArrowDown')).toBe(idOf(3));
    // From 40, one row up is 8: fixture 2 covers 10-12, not 8, so the nearest start above is 2.
    expect(neighbourFixture(fixtures, idOf(3), 'ArrowUp')).toBe(idOf(2));
  });

  it('keeps the current fixture when there is nothing further that way', () => {
    expect(neighbourFixture(fixtures, idOf(4), 'ArrowDown')).toBe(idOf(4));
    expect(neighbourFixture(fixtures, idOf(1), 'ArrowUp')).toBe(idOf(1));
  });

  it('starts from the first or last fixture when none is current', () => {
    expect(neighbourFixture(fixtures, null, 'ArrowRight')).toBe(idOf(1));
    expect(neighbourFixture(fixtures, null, 'ArrowLeft')).toBe(idOf(4));
    expect(neighbourFixture([], null, 'ArrowRight')).toBeNull();
  });
});

describe('universe tabs', () => {
  it('lists used universes, asked-for ones and the current one, ascending and unique', () => {
    expect(tabUniverses([3, 1], [9, 3], 2)).toEqual([1, 2, 3, 9]);
    expect(tabUniverses([], [], 1)).toEqual([1]);
  });
});

describe('patch drag and drop payloads', () => {
  const transfer = () => {
    const data = new Map<string, string>();
    return {
      setData: (type: string, value: string) => void data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      get types() {
        return [...data.keys()];
      },
      effectAllowed: 'none',
    };
  };

  it('round-trips a library type with its mode and an unpatched fixture', () => {
    const t = transfer();
    writePatchDrag(t as unknown as DataTransfer, {
      kind: 'profile',
      choice: { kind: 'library', key: 'ofl/a/b' },
      modeIndex: 2,
    });
    expect(hasPatchDrag(t as unknown as DataTransfer)).toBe(true);
    expect(readPatchDrag(t as unknown as DataTransfer)).toEqual({
      kind: 'profile',
      choice: { kind: 'library', key: 'ofl/a/b' },
      modeIndex: 2,
    });
    const f = transfer();
    writePatchDrag(f as unknown as DataTransfer, { kind: 'fixture', id: 'abc' });
    expect(readPatchDrag(f as unknown as DataTransfer)).toEqual({ kind: 'fixture', id: 'abc' });
  });

  it('ignores other drags and garbage', () => {
    expect(hasPatchDrag({ types: ['Files'] })).toBe(false);
    expect(readPatchDrag(null)).toBeNull();
    expect(readPatchDrag({ getData: () => '{nope' })).toBeNull();
    expect(
      readPatchDrag({
        getData: (type: string) => (type === PATCH_DND_TYPE ? '{"kind":"other"}' : ''),
      }),
    ).toBeNull();
  });
});

describe('the Add fixtures request store', () => {
  beforeEach(() => patchAddStore.reset());

  it('bumps the revision for each request and tells whether the panel is open', () => {
    const listener = vi.fn();
    const off = patchAddStore.subscribe(listener);
    expect(patchAddStore.isOpen()).toBe(false);
    patchAddStore.prefillAddress(2, 45);
    expect(patchAddStore.get()).toMatchObject({ rev: 1, universe: 2, address: 45 });
    patchAddStore.useProfile({ kind: 'venue', profileId: 'p' }, 1);
    expect(patchAddStore.get()).toMatchObject({
      rev: 2,
      choice: { kind: 'venue', profileId: 'p' },
      modeIndex: 1,
      universe: null,
    });
    const close = patchAddStore.registerOpen();
    expect(patchAddStore.isOpen()).toBe(true);
    close();
    expect(patchAddStore.isOpen()).toBe(false);
    expect(listener).toHaveBeenCalled();
    off();
  });

  it('only notifies when the preview really changes', () => {
    const listener = vi.fn();
    const off = patchAddStore.subscribe(listener);
    patchAddStore.setPreview([{ universe: 1, start: 1, end: 3 }]);
    patchAddStore.setPreview([{ universe: 1, start: 1, end: 3 }]);
    expect(listener).toHaveBeenCalledTimes(1);
    patchAddStore.setPreview([]);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
  });
});

describe('checkFootprint', () => {
  // Fx 1 on 1-3, Fx 2 on 10-12.
  const sample = () => blocks({ number: 1, address: 1 }, { number: 2, address: 10 });

  it('fits in free addresses, including a snug gap between two fixtures', () => {
    expect(checkFootprint(sample(), 4, 6)).toEqual({
      start: 4,
      end: 9,
      footprint: 6,
      ok: true,
      reasons: [],
    });
    expect(checkFootprint(sample(), 4, 7).ok).toBe(false);
  });

  it('names every fixture it overlaps, in address order, once', () => {
    const fit = checkFootprint(sample(), 3, 9);
    expect(fit.ok).toBe(false);
    expect(fit.reasons).toEqual([{ kind: 'overlap', names: ['Fx 1', 'Fx 2'] }]);
  });

  it('does not collide with the fixture being re-addressed', () => {
    const list = sample();
    const own = list[0]?.row.id;
    expect(checkFootprint(list, 2, 3).ok).toBe(false);
    expect(checkFootprint(list, 2, 3, own).ok).toBe(true);
  });

  it('runs past 512: says how many channels it needs and how many are left, cut at 512', () => {
    const fit = checkFootprint([], 504, 16);
    expect(fit).toMatchObject({ start: 504, end: 512, ok: false });
    expect(fit.reasons).toEqual([{ kind: 'overflow', needed: 16, left: 9 }]);
    expect(checkFootprint([], 497, 16).ok).toBe(true);
    expect(checkFootprint([], 512, 1).ok).toBe(true);
    // Both problems at once are both reported.
    expect(checkFootprint(blocks({ number: 1, address: 510 }), 509, 8).reasons).toHaveLength(2);
  });
});

describe('the patch drag store', () => {
  it('keeps what the drag source says, for the grid to read while dragging', () => {
    const transfer = { setData: vi.fn(), effectAllowed: 'none' } as unknown as DataTransfer;
    writePatchDrag(
      transfer,
      { kind: 'fixture', id: 'a' },
      { footprint: 7, label: 'Spare', modeName: null },
    );
    expect(patchDragStore.get()).toEqual({ footprint: 7, label: 'Spare', modeName: null });
    document.dispatchEvent(new Event('dragend'));
    expect(patchDragStore.get()).toBeNull();
    // A drag with nothing to say leaves nothing behind.
    writePatchDrag(transfer, { kind: 'fixture', id: 'a' });
    expect(patchDragStore.get()).toBeNull();
  });
});
