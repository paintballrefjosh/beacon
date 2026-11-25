import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PATCH_DND_TYPE, patchDragStore } from '../src/lib/patch-dnd.js';
import type { PatchDragPayload } from '../src/lib/patch-dnd.js';
import { buildRows } from '../src/lib/patch-rows.js';
import type { PatchRow } from '../src/lib/patch-rows.js';
import { PatchGrid } from '../src/panels/patch-grid.js';
import { addFixturesPopup } from '../src/state/add-fixtures-popup.js';
import { patchAddStore } from '../src/state/patch-add.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const profile = makeProfile(); // first mode: 3 channels

function rowsFor(): PatchRow[] {
  const fixtures = [
    makeFixture(profile, { number: 1, name: 'Front 1', universe: 1, address: 1 }), // 1-3
    makeFixture(profile, { number: 2, name: 'Front 2', universe: 1, address: 3 }), // 3-5, overlaps
    makeFixture(profile, { number: 3, name: 'Back', universe: 1, address: 10 }), // 10-12
    makeFixture(profile, { number: 4, name: 'Side', universe: 2, address: 20 }), // 2.020-022
    makeFixture(profile, { number: 5, name: 'Spare' }), // not patched
  ];
  const conflicts = [
    {
      universe: 1,
      from: 3,
      to: 3,
      fixtures: [
        { id: fixtures[0]!.id, number: 1, name: 'Front 1' },
        { id: fixtures[1]!.id, number: 2, name: 'Front 2' },
      ] as [
        { id: (typeof fixtures)[0]['id']; number: number; name: string },
        { id: (typeof fixtures)[0]['id']; number: number; name: string },
      ],
    },
  ];
  const built = buildRows(fixtures, [profile], conflicts);
  return [...built.patched, ...built.unpatched];
}

interface HarnessProps {
  canEdit?: boolean;
  onEditRow?: (row: PatchRow) => void;
  onReaddress?: () => void;
  onDeleteSelected?: () => void;
  onMove?: (row: PatchRow, universe: number, address: number) => Promise<string | null>;
  onDropPayload?: (
    payload: PatchDragPayload,
    universe: number,
    address: number,
  ) => Promise<string | null>;
  rows?: PatchRow[];
  onSelect?: (ids: string[]) => void;
}

function Harness(props: HarnessProps) {
  const [selection, setSelection] = useState<string[]>([]);
  // Fixture ids are made up on every call: build the rows once.
  const [rows] = useState(() => props.rows ?? rowsFor());
  return (
    <PatchGrid
      rows={rows}
      selection={selection}
      onSelectionChange={(ids) => {
        setSelection(ids);
        props.onSelect?.(ids);
      }}
      canEdit={props.canEdit ?? true}
      {...(props.onEditRow ? { onEditRow: props.onEditRow } : {})}
      {...(props.onReaddress ? { onReaddress: props.onReaddress } : {})}
      {...(props.onDeleteSelected ? { onDeleteSelected: props.onDeleteSelected } : {})}
      {...(props.onMove ? { onMove: props.onMove } : {})}
      {...(props.onDropPayload ? { onDropPayload: props.onDropPayload } : {})}
    />
  );
}

const cell = (container: HTMLElement, address: number) =>
  container.querySelector<HTMLElement>(`[data-address="${address}"]`)!;
const fixtureButton = (name: RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  patchAddStore.reset();
  patchDragStore.set(null);
});
afterEach(() => {
  patchAddStore.reset();
  patchDragStore.set(null);
});

describe('PatchGrid: tabs and cells', () => {
  it('has a tab per universe in use with its fixture count and a conflict badge', () => {
    render(<Harness />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[0]).toHaveTextContent('Universe 1');
    expect(within(tabs[0]!).getByLabelText('3 fixtures')).toHaveTextContent('3');
    expect(within(tabs[0]!).getByText(/overlapping fixtures/)).toBeTruthy();
    expect(within(tabs[1]!).getByLabelText('1 fixture')).toHaveTextContent('1');
    expect(within(tabs[1]!).queryByText(/overlapping fixtures/)).toBeNull();
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 1 patch grid');
  });

  it('draws all 512 addresses with their number, and a label on the first cell of a fixture', () => {
    const { container } = render(<Harness />);
    expect(container.querySelectorAll('[data-address]')).toHaveLength(512);
    expect(cell(container, 200)).toHaveTextContent('200');
    const front1 = fixtureButton(/^1 Front 1/);
    expect(front1).toHaveAttribute('data-address', '1');
    expect(front1).toHaveTextContent('Front 1');
    // Only the first cell carries the name; the other cells of the fixture are painted.
    expect(cell(container, 2)).not.toHaveTextContent('Front 1');
    expect(cell(container, 2)).toHaveAttribute('data-fixture', front1.getAttribute('data-fixture'));
    expect(front1).toHaveAttribute('title', expect.stringContaining('1.001–1.003 (3 channels)'));
    expect(front1).toHaveAttribute('title', expect.stringContaining('Chauvet SlimPAR 56'));
    // Universe 2's fixture is not on this grid.
    expect(screen.queryByRole('button', { name: /^4 Side/ })).toBeNull();
  });

  it('shows overlapping addresses as conflicts, in a list and in the summary', () => {
    const { container } = render(<Harness />);
    expect(cell(container, 3)).toHaveAttribute('data-conflict', 'true');
    expect(cell(container, 2)).not.toHaveAttribute('data-conflict');
    expect(cell(container, 1)).not.toHaveAttribute('data-conflict');
    expect(cell(container, 10)).not.toHaveAttribute('data-conflict');
    expect(screen.getByRole('list', { name: 'Overlapping addresses' })).toHaveTextContent(
      '1.003 is used by 1 Front 1, 2 Front 2',
    );
    expect(screen.getByTestId('patch-universe-summary')).toHaveTextContent(
      'Universe 1: 8 of 512 addresses used, 504 free',
    );
    expect(screen.getByTestId('patch-universe-summary')).toHaveTextContent('1 overlapping range');
  });

  it('switches universe with the tabs and with the arrow keys', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: /Universe 2/ }));
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 2 patch grid');
    expect(fixtureButton(/^4 Side/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^1 Front 1/ })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Overlapping addresses' })).toBeNull();

    screen.getByRole('tab', { name: /Universe 2/ }).focus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 1 patch grid');
  });

  it('can show another universe with the plus tab', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Show another universe' }));
    await user.type(screen.getByLabelText('Universe number'), '9{Enter}');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 9 patch grid');
    expect(screen.getByRole('status')).toHaveTextContent('All 512 addresses are free');
    expect(screen.getByRole('tab', { name: /Universe 9/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('jumps to the universe of a fixture selected somewhere else', () => {
    const rows = rowsFor();
    const side = rows.find((r) => r.number === 4)!;
    const { rerender } = render(
      <PatchGrid rows={rows} selection={[]} onSelectionChange={() => undefined} canEdit />,
    );
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 1 patch grid');
    rerender(
      <PatchGrid rows={rows} selection={[side.id]} onSelectionChange={() => undefined} canEdit />,
    );
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 2 patch grid');
    expect(fixtureButton(/^4 Side/)).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps a "Not patched (N)" chip that lists the unpatched fixtures', async () => {
    const user = userEvent.setup();
    const seen: string[][] = [];
    const rows = rowsFor();
    render(<Harness rows={rows} onSelect={(ids) => seen.push(ids)} />);
    const chip = screen.getByRole('button', { name: 'Not patched (1)' });
    expect(chip).toHaveAttribute('aria-expanded', 'false');
    await user.click(chip);
    const list = screen.getByRole('group', { name: 'Fixtures that are not patched' });
    await user.click(within(list).getByRole('button', { name: /Spare/ }));
    expect(seen.at(-1)).toEqual([rows.find((r) => r.number === 5)?.id]);
  });
});

describe('PatchGrid: hover, selection and the selection bar', () => {
  it('outlines every cell of a fixture while any one of them is hovered', async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);
    expect(container.querySelectorAll('[data-hover]')).toHaveLength(0);
    await user.hover(cell(container, 11)); // the middle of Back (10-12)
    const hovered = [...container.querySelectorAll('[data-hover]')].map((c) =>
      c.getAttribute('data-address'),
    );
    expect(hovered).toEqual(['10', '11', '12']);
    await user.hover(cell(container, 100)); // a free address
    expect(container.querySelectorAll('[data-hover]')).toHaveLength(0);
    await user.hover(cell(container, 1));
    // Front 1 is 1-3 (3 is shared with Front 2: both of its cells are outlined too).
    expect(
      [...container.querySelectorAll('[data-hover]')].map((c) => c.getAttribute('data-address')),
    ).toEqual(['1', '2', '3']);
  });

  it('selects on click, replaces on the next click, and adds with ctrl or shift', async () => {
    const user = userEvent.setup();
    const seen: string[][] = [];
    const rows = rowsFor();
    const id = (n: number) => rows.find((r) => r.number === n)!.id;
    const { container } = render(<Harness rows={rows} onSelect={(ids) => seen.push(ids)} />);
    await user.click(cell(container, 11));
    expect(seen.at(-1)).toEqual([id(3)]);
    expect(fixtureButton(/^3 Back/)).toHaveAttribute('aria-pressed', 'true');
    // Every cell of the fixture shows as selected.
    expect(
      [...container.querySelectorAll('[data-selected]')].map((c) => c.getAttribute('data-address')),
    ).toEqual(['10', '11', '12']);

    await user.click(cell(container, 1));
    expect(seen.at(-1)).toEqual([id(1)]);

    await user.keyboard('{Control>}');
    await user.click(cell(container, 11));
    await user.keyboard('{/Control}');
    expect(seen.at(-1)).toEqual([id(1), id(3)]);

    // Shift selects the range in between, in address order.
    await user.click(cell(container, 4)); // Front 2 (3-5) alone
    await user.keyboard('{Shift>}');
    await user.click(cell(container, 12));
    await user.keyboard('{/Shift}');
    expect(seen.at(-1)).toEqual([id(2), id(3)]);
  });

  it('shows the selection bar with Re-address, Delete selected and Clear', async () => {
    const user = userEvent.setup();
    const onReaddress = vi.fn();
    const onDeleteSelected = vi.fn();
    const { container } = render(
      <Harness onReaddress={onReaddress} onDeleteSelected={onDeleteSelected} />,
    );
    const bar = screen.getByTestId('patch-selection-bar');
    expect(within(bar).queryByRole('button', { name: 'Delete selected' })).toBeNull();
    await user.click(cell(container, 1));
    await user.keyboard('{Control>}');
    await user.click(cell(container, 10));
    await user.keyboard('{/Control}');
    expect(within(bar).getByText('2 fixtures selected')).toBeInTheDocument();
    await user.click(within(bar).getByRole('button', { name: 'Re-address…' }));
    expect(onReaddress).toHaveBeenCalledTimes(1);
    await user.click(within(bar).getByRole('button', { name: 'Delete selected' }));
    expect(onDeleteSelected).toHaveBeenCalledTimes(1);
    await user.click(within(bar).getByRole('button', { name: 'Clear' }));
    expect(within(bar).queryByText(/selected/)).toBeNull();
    expect(container.querySelectorAll('[data-selected]')).toHaveLength(0);
  });

  it('offers no editing in the selection bar to people who cannot edit', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <Harness canEdit={false} onReaddress={vi.fn()} onDeleteSelected={vi.fn()} />,
    );
    await user.click(cell(container, 1));
    const bar = screen.getByTestId('patch-selection-bar');
    expect(within(bar).getByText('1 fixture selected')).toBeInTheDocument();
    expect(within(bar).queryByRole('button', { name: 'Re-address…' })).toBeNull();
    expect(within(bar).queryByRole('button', { name: 'Delete selected' })).toBeNull();
    expect(within(bar).getByRole('button', { name: 'Clear' })).toBeInTheDocument();
  });

  it('clears the selection when a free address is clicked', async () => {
    const user = userEvent.setup();
    const seen: string[][] = [];
    const { container } = render(<Harness onSelect={(ids) => seen.push(ids)} />);
    await user.click(cell(container, 10));
    await user.click(cell(container, 300));
    expect(seen.at(-1)).toEqual([]);
  });
});

describe('PatchGrid: editing, keyboard and prefill', () => {
  it('opens the editor on double-click, Enter and F2 for an admin, and not for anyone else', async () => {
    const user = userEvent.setup();
    const onEditRow = vi.fn();
    const { unmount, container } = render(<Harness onEditRow={onEditRow} />);
    await user.dblClick(cell(container, 11));
    expect(onEditRow).toHaveBeenCalledTimes(1);
    expect(onEditRow.mock.calls[0]?.[0]).toMatchObject({ number: 3 });
    fixtureButton(/^3 Back/).focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{F2}');
    expect(onEditRow).toHaveBeenCalledTimes(3);
    unmount();

    const readOnly = vi.fn();
    const view = render(<Harness canEdit={false} onEditRow={readOnly} />);
    await user.dblClick(cell(view.container, 11));
    fixtureButton(/^3 Back/).focus();
    await user.keyboard('{Enter}');
    expect(readOnly).not.toHaveBeenCalled();
    expect(screen.getByText(/Only an administrator can change the patch/)).toBeInTheDocument();
  });

  it('moves between fixtures with the arrow keys, selecting as it goes, and Home/End', async () => {
    const user = userEvent.setup();
    const seen: string[][] = [];
    const rows = rowsFor();
    const id = (n: number) => rows.find((r) => r.number === n)!.id;
    render(<Harness rows={rows} onSelect={(ids) => seen.push(ids)} />);
    const first = fixtureButton(/^1 Front 1/);
    first.focus();
    await user.keyboard('{ArrowRight}');
    expect(fixtureButton(/^2 Front 2/)).toHaveFocus();
    expect(seen.at(-1)).toEqual([id(2)]);
    await user.keyboard('{End}');
    expect(fixtureButton(/^3 Back/)).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(fixtureButton(/^2 Front 2/)).toHaveFocus();
    await user.keyboard('{Home}');
    expect(first).toHaveFocus();
    // Shift+arrow adds to the selection.
    await user.keyboard('{Shift>}{ArrowRight}{/Shift}');
    expect(seen.at(-1)).toEqual([id(1), id(2)]);
  });

  it('keeps one tab stop for the whole grid', () => {
    render(<Harness />);
    const stops = screen.getAllByRole('button').filter((b) => b.getAttribute('tabindex') === '0');
    expect(stops.filter((b) => b.hasAttribute('data-anchor'))).toHaveLength(1);
  });

  it('asks to delete with the Delete key, selecting the focused fixture first', async () => {
    const user = userEvent.setup();
    const onDeleteSelected = vi.fn();
    const seen: string[][] = [];
    render(<Harness onDeleteSelected={onDeleteSelected} onSelect={(ids) => seen.push(ids)} />);
    fixtureButton(/^3 Back/).focus();
    await user.keyboard('{Delete}');
    expect(onDeleteSelected).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)).toHaveLength(1);
  });

  it('does not delete for people who cannot edit', async () => {
    const user = userEvent.setup();
    const onDeleteSelected = vi.fn();
    render(<Harness canEdit={false} onDeleteSelected={onDeleteSelected} />);
    fixtureButton(/^3 Back/).focus();
    await user.keyboard('{Delete}');
    expect(onDeleteSelected).not.toHaveBeenCalled();
  });

  it('prefills Add fixtures with the universe and address of a clicked free cell, when it is open', async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);
    await user.click(cell(container, 77));
    expect(patchAddStore.get().rev).toBe(0); // the panel is not open: nothing to prefill
    const close = patchAddStore.registerOpen();
    await user.click(cell(container, 77));
    expect(patchAddStore.get()).toMatchObject({ universe: 1, address: 77 });
    await user.click(screen.getByRole('tab', { name: /Universe 2/ }));
    await user.click(cell(container, 5));
    expect(patchAddStore.get()).toMatchObject({ universe: 2, address: 5 });
    close();
  });

  it('opens the Add fixtures popup at a free cell on double-click, and leaves a fixture cell to the editor', async () => {
    const user = userEvent.setup();
    addFixturesPopup.reset();
    const onEditRow = vi.fn();
    const { container } = render(<Harness onEditRow={onEditRow} />);
    await user.dblClick(cell(container, 77));
    expect(addFixturesPopup.get()).toMatchObject({
      open: true,
      initial: { universe: 1, address: 77 },
    });
    expect(onEditRow).not.toHaveBeenCalled();
    addFixturesPopup.reset();
    await user.dblClick(cell(container, 11));
    expect(addFixturesPopup.get().open).toBe(false);
    expect(onEditRow).toHaveBeenCalledTimes(1);
  });

  it('does not open the popup on double-click for people who cannot edit', async () => {
    const user = userEvent.setup();
    addFixturesPopup.reset();
    const { container } = render(<Harness canEdit={false} />);
    await user.dblClick(cell(container, 77));
    expect(addFixturesPopup.get().open).toBe(false);
  });

  it('does not prefill for people who cannot edit', async () => {
    const user = userEvent.setup();
    const close = patchAddStore.registerOpen();
    const { container } = render(<Harness canEdit={false} />);
    await user.click(cell(container, 77));
    expect(patchAddStore.get().rev).toBe(0);
    close();
  });

  it('outlines the addresses the Add fixtures panel will fill', () => {
    const { container } = render(<Harness />);
    act(() => patchAddStore.setPreview([{ universe: 1, start: 20, end: 22 }]));
    expect(
      [...container.querySelectorAll('[data-preview]')].map((c) => c.getAttribute('data-address')),
    ).toEqual(['20', '21', '22']);
    act(() => patchAddStore.setPreview([{ universe: 2, start: 20, end: 22 }]));
    expect(container.querySelectorAll('[data-preview]')).toHaveLength(0);
    // A preview in another universe gets its tab.
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    act(() => patchAddStore.setPreview([{ universe: 5, start: 1, end: 3 }]));
    expect(screen.getAllByRole('tab')).toHaveLength(3);
  });
});

describe('PatchGrid: drag and drop', () => {
  // jsdom has no layout: give the grid a size to measure (32 columns of 20 px, 2 px gaps).
  const mockGridBox = () =>
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute('role') === 'tabpanel'
        ? ({ left: 0, top: 0, width: 702, height: 350, right: 702, bottom: 350 } as DOMRect)
        : ({ left: 0, top: 0, width: 0, height: 0 } as DOMRect);
    });
  const at = (address: number) => {
    const col = (address - 1) % 32;
    const row = Math.floor((address - 1) / 32);
    return { clientX: col * 22 + 10, clientY: row * 22 + 10 };
  };

  it('drags a fixture to a new start address and reports a refusal', async () => {
    const rect = mockGridBox();
    const onMove = vi.fn<
      (row: PatchRow, universe: number, address: number) => Promise<string | null>
    >(() => Promise.resolve(null));
    const { container } = render(<Harness onMove={onMove} />);
    const back = cell(container, 10); // Back is 10-12
    // Grab it on its first cell and drop on address 70 (row 2, column 5).
    fireEvent.pointerDown(back, { button: 0, pointerId: 1, ...at(10) });
    fireEvent.pointerMove(back, { pointerId: 1, ...at(70) });
    expect(
      [...container.querySelectorAll('[data-ghost]')].map((c) => c.getAttribute('data-address')),
    ).toEqual(['70', '71', '72']);
    fireEvent.pointerUp(back, { pointerId: 1, ...at(70) });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove.mock.calls[0]?.[0]).toMatchObject({ number: 3 });
    expect(onMove.mock.calls[0]?.slice(1)).toEqual([1, 70]);
    // The click that ends a drag does not select the fixture.
    fireEvent.click(back);
    expect(fixtureButton(/^3 Back/)).toHaveAttribute('aria-pressed', 'false');

    // A refusal is shown under the grid.
    await act(() => Promise.resolve());
    onMove.mockResolvedValueOnce('These fixtures would overlap on the same DMX addresses.');
    fireEvent.pointerDown(back, { button: 0, pointerId: 1, ...at(10) });
    fireEvent.pointerMove(back, { pointerId: 1, ...at(70) });
    fireEvent.pointerUp(back, { pointerId: 1, ...at(70) });
    expect(await screen.findByRole('alert')).toHaveTextContent('would overlap');
    rect.mockRestore();
  });

  it('keeps the grabbed address under the pointer and stays inside the universe', () => {
    const rect = mockGridBox();
    const onMove = vi.fn(() => Promise.resolve(null));
    const { container } = render(<Harness onMove={onMove} />);
    const back = cell(container, 11);
    // Grab the middle cell (11) and drop it on the last address: clamped so 3 channels still fit.
    fireEvent.pointerDown(back, { button: 0, pointerId: 1, ...at(11) });
    fireEvent.pointerMove(back, { pointerId: 1, ...at(512) });
    fireEvent.pointerUp(back, { pointerId: 1, ...at(512) });
    expect(onMove.mock.calls[0]?.slice(1)).toEqual([1, 510]);
    rect.mockRestore();
  });

  it('does not drag for people who cannot edit, and a short press is a click', () => {
    const onMove = vi.fn(() => Promise.resolve(null));
    const { container } = render(<Harness canEdit={false} onMove={onMove} />);
    const back = cell(container, 10);
    fireEvent.pointerDown(back, { button: 0, clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerMove(back, { clientX: 400, clientY: 300, pointerId: 1 });
    fireEvent.pointerUp(back, { clientX: 400, clientY: 300, pointerId: 1 });
    expect(onMove).not.toHaveBeenCalled();
    expect(container.querySelector('[data-ghost]')).toBeNull();

    const view = render(<Harness onMove={onMove} />);
    const target = cell(view.container, 10);
    fireEvent.pointerDown(target, { button: 0, clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerUp(target, { clientX: 6, clientY: 5, pointerId: 1 });
    expect(onMove).not.toHaveBeenCalled();
  });

  const dropOn = (target: HTMLElement, payload: PatchDragPayload | null) => {
    const event = createEvent.drop(target);
    Object.defineProperty(event, 'dataTransfer', {
      value: {
        types: payload ? [PATCH_DND_TYPE] : [],
        getData: (type: string) =>
          payload && type === PATCH_DND_TYPE ? JSON.stringify(payload) : '',
        dropEffect: 'none',
      },
    });
    fireEvent(target, event);
  };

  it('drops a library type or an unpatched fixture on an address', () => {
    const onDropPayload = vi.fn(() => Promise.resolve(null as string | null));
    const { container } = render(<Harness onDropPayload={onDropPayload} />);
    dropOn(cell(container, 100), {
      kind: 'profile',
      choice: { kind: 'library', key: 'ofl/a/b' },
      modeIndex: 1,
    });
    expect(onDropPayload).toHaveBeenCalledWith(
      { kind: 'profile', choice: { kind: 'library', key: 'ofl/a/b' }, modeIndex: 1 },
      1,
      100,
    );
    dropOn(cell(container, 101), { kind: 'fixture', id: 'abc' });
    expect(onDropPayload).toHaveBeenLastCalledWith({ kind: 'fixture', id: 'abc' }, 1, 101);
    dropOn(cell(container, 102), null);
    expect(onDropPayload).toHaveBeenCalledTimes(2);
  });

  it('shows why a drop was refused', async () => {
    const onDropPayload = vi.fn(() => Promise.resolve('No room there.' as string | null));
    const { container } = render(<Harness onDropPayload={onDropPayload} />);
    dropOn(cell(container, 100), { kind: 'fixture', id: 'abc' });
    expect(await screen.findByRole('alert')).toHaveTextContent('No room there.');
  });

  it('ignores drops from people who cannot edit', () => {
    const onDropPayload = vi.fn(() => Promise.resolve(null));
    const { container } = render(<Harness canEdit={false} onDropPayload={onDropPayload} />);
    dropOn(cell(container, 100), { kind: 'fixture', id: 'abc' });
    expect(onDropPayload).not.toHaveBeenCalled();
  });
});

describe('PatchGrid: footprint while dragging a library type or an unpatched fixture', () => {
  const dragOver = (target: HTMLElement) => {
    const event = createEvent.dragOver(target);
    Object.defineProperty(event, 'dataTransfer', {
      value: { types: [PATCH_DND_TYPE], dropEffect: 'none' },
    });
    fireEvent(target, event);
  };
  const ghosts = (container: HTMLElement) =>
    [...container.querySelectorAll('[data-ghost]')].map((c) =>
      Number(c.getAttribute('data-address')),
    );
  const type = (footprint: number) =>
    patchDragStore.set({ footprint, label: 'Acme Wash', modeName: 'Extended' });

  it('outlines every address the type takes and says it fits', () => {
    const { container } = render(<Harness onDropPayload={() => Promise.resolve(null)} />);
    type(16);
    dragOver(cell(container, 20));
    expect(ghosts(container)).toEqual(Array.from({ length: 16 }, (_, i) => 20 + i));
    expect(cell(container, 20)).toHaveAttribute('data-fit', 'ok');
    const status = screen.getByTestId('patch-drop-status');
    expect(status).toHaveAttribute('data-fit', 'ok');
    expect(status).toHaveTextContent(
      'Acme Wash, Extended mode: 1.020–1.035 (16 channels). Fits here.',
    );
  });

  it('says which fixtures it overlaps', () => {
    const { container } = render(<Harness onDropPayload={() => Promise.resolve(null)} />);
    type(8);
    dragOver(cell(container, 5)); // 5-12: Front 2 and Back are in the way
    expect(cell(container, 12)).toHaveAttribute('data-fit', 'bad');
    expect(screen.getByTestId('patch-drop-status')).toHaveAttribute('data-fit', 'bad');
    expect(screen.getByTestId('patch-drop-status')).toHaveTextContent(
      'Does not fit: overlaps Front 2, Back',
    );
  });

  it('says how many channels are left when it runs past 512, and does not drop it', async () => {
    const onDropPayload = vi.fn(() => Promise.resolve(null as string | null));
    const { container } = render(<Harness onDropPayload={onDropPayload} />);
    type(16);
    dragOver(cell(container, 504));
    expect(ghosts(container)).toEqual(Array.from({ length: 9 }, (_, i) => 504 + i));
    expect(screen.getByTestId('patch-drop-status')).toHaveTextContent(
      'needs 16 channels, only 9 left',
    );
    const event = createEvent.drop(cell(container, 504));
    Object.defineProperty(event, 'dataTransfer', {
      value: {
        types: [PATCH_DND_TYPE],
        getData: () =>
          JSON.stringify({ kind: 'profile', choice: { kind: 'library', key: 'x' }, modeIndex: 0 }),
      },
    });
    fireEvent(cell(container, 504), event);
    expect(onDropPayload).not.toHaveBeenCalled();
    expect(await screen.findByRole('alert')).toHaveTextContent('needs 16 channels, only 9 left');
  });

  it('ignores the fixture itself when it is an unpatched one being dropped', () => {
    const { container } = render(<Harness onDropPayload={() => Promise.resolve(null)} />);
    patchDragStore.set({ footprint: 3, label: '5 Spare', modeName: null, fixtureId: 'nope' });
    dragOver(cell(container, 100));
    expect(ghosts(container)).toEqual([100, 101, 102]);
    expect(screen.getByTestId('patch-drop-status')).toHaveTextContent('5 Spare: 1.100–1.102');
  });

  it('keeps the single-cell outline when the drag does not say how big it is', () => {
    const { container } = render(<Harness onDropPayload={() => Promise.resolve(null)} />);
    dragOver(cell(container, 100));
    expect(ghosts(container)).toEqual([100]);
    expect(screen.queryByTestId('patch-drop-status')).toBeNull();
  });

  it('shows the same fit message while re-addressing a patched fixture by dragging', () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('role') === 'tabpanel'
          ? ({ left: 0, top: 0, width: 702, height: 350, right: 702, bottom: 350 } as DOMRect)
          : ({ left: 0, top: 0, width: 0, height: 0 } as DOMRect);
      });
    const { container } = render(<Harness onMove={() => Promise.resolve(null)} />);
    const back = cell(container, 10);
    fireEvent.pointerDown(back, { button: 0, pointerId: 1, clientX: 9 * 22 + 10, clientY: 10 });
    // Over Front 1 and 2 (addresses 1-5): it overlaps them.
    fireEvent.pointerMove(back, { pointerId: 1, clientX: 10, clientY: 10 });
    expect(screen.getByTestId('patch-drop-status')).toHaveTextContent('overlaps Front 1, Front 2');
    // Over free addresses (row 2): it fits (and does not collide with itself).
    fireEvent.pointerMove(back, { pointerId: 1, clientX: 5 * 22 + 10, clientY: 22 + 10 });
    expect(screen.getByTestId('patch-drop-status')).toHaveAttribute('data-fit', 'ok');
    rect.mockRestore();
  });
});

describe('PatchGrid: names of fixtures about to be added', () => {
  it('draws each pending name in its first pending cell', () => {
    const { container } = render(<Harness />);
    act(() =>
      patchAddStore.setPreview([
        { universe: 1, start: 20, end: 23, label: 'Wash 7' },
        { universe: 1, start: 24, end: 27, label: 'Wash 8' },
        { universe: 2, start: 1, end: 4, label: 'Elsewhere' },
      ]),
    );
    expect(cell(container, 20).querySelector('[data-pending-label]')).toHaveTextContent('Wash 7');
    expect(cell(container, 24).querySelector('[data-pending-label]')).toHaveTextContent('Wash 8');
    expect(cell(container, 21).querySelector('[data-pending-label]')).toBeNull();
    expect(container.querySelectorAll('[data-pending-label]')).toHaveLength(2);
  });

  it('puts the name of a fixture that crosses a row in the first row only once per range', () => {
    const { container } = render(<Harness />);
    act(() => patchAddStore.setPreview([{ universe: 1, start: 31, end: 34, label: 'Long' }]));
    expect(container.querySelectorAll('[data-pending-label]')).toHaveLength(1);
    expect(cell(container, 31).querySelector('[data-pending-label]')).toHaveTextContent('Long');
  });
});
