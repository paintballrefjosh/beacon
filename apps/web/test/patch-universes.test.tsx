import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { buildRows } from '../src/lib/patch-rows.js';
import type { PatchRow } from '../src/lib/patch-rows.js';
import { PatchUniverses } from '../src/panels/patch-universes.js';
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

function Harness(props: {
  canEdit?: boolean;
  onEditRow?: (row: PatchRow) => void;
  onMove?: (row: PatchRow, universe: number, address: number) => Promise<string | null>;
  rows?: PatchRow[];
  onSelect?: (ids: string[]) => void;
}) {
  const [selection, setSelection] = useState<string[]>([]);
  // Fixture ids are made up on every call: build the rows once.
  const [rows] = useState(() => props.rows ?? rowsFor());
  return (
    <PatchUniverses
      rows={rows}
      selection={selection}
      onSelectionChange={(ids) => {
        setSelection(ids);
        props.onSelect?.(ids);
      }}
      canEdit={props.canEdit ?? true}
      {...(props.onEditRow ? { onEditRow: props.onEditRow } : {})}
      {...(props.onMove ? { onMove: props.onMove } : {})}
    />
  );
}

describe('PatchUniverses', () => {
  it('has a tab for each universe in use, opens the first and says how much is free', () => {
    render(<Harness />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      expect.stringContaining('Universe 1'),
      'Universe 2',
    ]);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 1 patch map');
    // Addresses 1-5 and 10-12 are used: 8 of 512.
    expect(screen.getByTestId('patch-universe-summary')).toHaveTextContent(
      'Universe 1: 8 of 512 addresses used, 504 free',
    );
  });

  it('draws all 512 addresses and a labelled block for each fixture of the universe', () => {
    const { container } = render(<Harness />);
    expect(container.querySelectorAll('[data-address]')).toHaveLength(512);
    const front1 = screen.getByRole('button', { name: /^1 Front 1/ });
    expect(front1).toHaveTextContent('1');
    expect(front1).toHaveTextContent('Front 1');
    // The tooltip and the accessible name carry the range and the type.
    expect(front1).toHaveAttribute('title', expect.stringContaining('1.001–1.003 (3 channels)'));
    expect(front1).toHaveAttribute('title', expect.stringContaining('Chauvet SlimPAR 56'));
    expect(screen.getByRole('button', { name: /^3 Back/ })).toBeInTheDocument();
    // Universe 2's fixture is not on this map.
    expect(screen.queryByRole('button', { name: /^4 Side/ })).toBeNull();
  });

  it('shows overlapping addresses in red, in the list below and on the fixtures involved', () => {
    const { container } = render(<Harness />);
    expect(screen.getByRole('button', { name: /^1 Front 1/ })).toHaveAttribute(
      'data-conflict',
      'true',
    );
    expect(screen.getByRole('button', { name: /^2 Front 2/ })).toHaveAttribute(
      'data-conflict',
      'true',
    );
    expect(screen.getByRole('button', { name: /^3 Back/ })).not.toHaveAttribute('data-conflict');
    expect(container.querySelectorAll('[data-overlap="3-3"]')).toHaveLength(1);
    expect(screen.getByRole('list', { name: 'Overlapping addresses' })).toHaveTextContent(
      '1.003 is used by 1 Front 1, 2 Front 2',
    );
    expect(screen.getByTestId('patch-universe-summary')).toHaveTextContent('1 overlapping range');
    // The tab warns too, for people who cannot see the color.
    expect(within(screen.getAllByRole('tab')[0]!).getByText(/overlapping fixtures/)).toBeTruthy();
  });

  it('switches universe with the tabs and with the arrow keys', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('tab', { name: 'Universe 2' }));
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 2 patch map');
    expect(screen.getByRole('button', { name: /^4 Side/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^1 Front 1/ })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Overlapping addresses' })).toBeNull();

    screen.getByRole('tab', { name: 'Universe 2' }).focus();
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 1 patch map');
  });

  it('can show a universe with nothing in it', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.type(screen.getByLabelText('Go to universe'), '9{Enter}');
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 9 patch map');
    expect(screen.getByRole('status')).toHaveTextContent('All 512 addresses are free');
    expect(screen.getByRole('tab', { name: 'Universe 9' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('selects the fixture on click (ctrl adds), and follows a selection made elsewhere', async () => {
    const user = userEvent.setup();
    const seen: string[][] = [];
    const rows = rowsFor();
    render(<Harness rows={rows} onSelect={(ids) => seen.push(ids)} />);
    const back = screen.getByRole('button', { name: /^3 Back/ });
    await user.click(back);
    expect(back).toHaveAttribute('aria-pressed', 'true');
    expect(seen.at(-1)).toEqual([rows.find((r) => r.number === 3)?.id]);
    await user.keyboard('{Control>}');
    await user.click(screen.getByRole('button', { name: /^1 Front 1/ }));
    await user.keyboard('{/Control}');
    expect(seen.at(-1)).toHaveLength(2);
  });

  it('jumps to the universe of a fixture selected somewhere else', () => {
    const rows = rowsFor();
    const side = rows.find((r) => r.number === 4)!;
    const { rerender } = render(
      <PatchUniverses rows={rows} selection={[]} onSelectionChange={() => undefined} canEdit />,
    );
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 1 patch map');
    rerender(
      <PatchUniverses
        rows={rows}
        selection={[side.id]}
        onSelectionChange={() => undefined}
        canEdit
      />,
    );
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('Universe 2 patch map');
    expect(screen.getByRole('button', { name: /^4 Side/ })).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens the editor on double-click and F2 for an admin, and not for anyone else', async () => {
    const user = userEvent.setup();
    const onEditRow = vi.fn();
    const { unmount } = render(<Harness onEditRow={onEditRow} />);
    const back = screen.getByRole('button', { name: /^3 Back/ });
    await user.dblClick(back);
    expect(onEditRow).toHaveBeenCalledTimes(1);
    expect(onEditRow.mock.calls[0]?.[0]).toMatchObject({ number: 3 });
    back.focus();
    await user.keyboard('{F2}');
    expect(onEditRow).toHaveBeenCalledTimes(2);
    unmount();

    const readOnly = vi.fn();
    render(<Harness canEdit={false} onEditRow={readOnly} />);
    await user.dblClick(screen.getByRole('button', { name: /^3 Back/ }));
    screen.getByRole('button', { name: /^3 Back/ }).focus();
    await user.keyboard('{F2}');
    expect(readOnly).not.toHaveBeenCalled();
    expect(screen.getByText(/Only an administrator can change the patch/)).toBeInTheDocument();
  });

  it('moves focus between blocks with the arrow keys and Home/End', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const first = screen.getByRole('button', { name: /^1 Front 1/ });
    first.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: /^2 Front 2/ })).toHaveFocus();
    await user.keyboard('{End}');
    expect(screen.getByRole('button', { name: /^3 Back/ })).toHaveFocus();
    await user.keyboard('{Home}');
    expect(first).toHaveFocus();
  });

  it('mentions fixtures that are not patched', () => {
    render(<Harness />);
    expect(
      screen.getByText('1 fixture is not patched, so it is not on the map.'),
    ).toBeInTheDocument();
  });

  it('drags a block to a new start address and reports a refusal', async () => {
    // jsdom has no layout: give the first cells a grid to measure (32 columns of 20 x 28 px).
    const cellRect = (address: number) => {
      const col = (address - 1) % 32;
      const row = Math.floor((address - 1) / 32);
      return {
        left: col * 20,
        top: row * 28,
        width: 20,
        height: 28,
        right: 0,
        bottom: 0,
      } as DOMRect;
    };
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const address = Number(this.getAttribute('data-address'));
        return address ? cellRect(address) : ({ left: 0, top: 0, width: 0, height: 0 } as DOMRect);
      });
    const onMove = vi.fn<
      (row: PatchRow, universe: number, address: number) => Promise<string | null>
    >(() => Promise.resolve(null));
    render(<Harness onMove={onMove} />);
    const back = screen.getByRole('button', { name: /^3 Back/ }); // 10-12
    // Grab it on address 10 (x 180-200, y row 0) and drop on address 70 (row 2, col 5).
    fireEvent.pointerDown(back, { button: 0, clientX: 185, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(back, { clientX: 110, clientY: 70, pointerId: 1 });
    expect(screen.getAllByTestId('patch-drop-target')).toHaveLength(1);
    fireEvent.pointerUp(back, { clientX: 110, clientY: 70, pointerId: 1 });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove.mock.calls[0]?.[0]).toMatchObject({ number: 3 });
    expect(onMove.mock.calls[0]?.slice(1)).toEqual([1, 70]);
    // The click that ends a drag does not select the fixture.
    fireEvent.click(back);
    expect(back).toHaveAttribute('aria-pressed', 'false');

    // A refusal is shown under the map.
    await act(() => Promise.resolve()); // the first move has finished
    onMove.mockResolvedValueOnce('These fixtures would overlap on the same DMX addresses.');
    fireEvent.pointerDown(back, { button: 0, clientX: 185, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(back, { clientX: 110, clientY: 70, pointerId: 1 });
    fireEvent.pointerUp(back, { clientX: 110, clientY: 70, pointerId: 1 });
    expect(await screen.findByRole('alert')).toHaveTextContent('would overlap');
    rect.mockRestore();
  });

  it('does not drag for people who cannot edit, and a short press is a click, not a drag', () => {
    const onMove = vi.fn(() => Promise.resolve(null));
    render(<Harness canEdit={false} onMove={onMove} />);
    const back = screen.getByRole('button', { name: /^3 Back/ });
    fireEvent.pointerDown(back, { button: 0, clientX: 5, clientY: 5, pointerId: 1 });
    fireEvent.pointerMove(back, { clientX: 400, clientY: 300, pointerId: 1 });
    fireEvent.pointerUp(back, { clientX: 400, clientY: 300, pointerId: 1 });
    expect(onMove).not.toHaveBeenCalled();
    expect(screen.queryByTestId('patch-drop-target')).toBeNull();
  });
});
