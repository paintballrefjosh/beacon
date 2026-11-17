import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { buildRows } from '../src/lib/patch-rows.js';
import type { PatchRow } from '../src/lib/patch-rows.js';
import { PatchTable, VIRTUALIZE_AFTER } from '../src/panels/patch-table.js';
import type { EditResult } from '../src/panels/patch-table.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const profile = makeProfile();

function rowsFor(count: number, unpatched = 0): { patched: PatchRow[]; unpatched: PatchRow[] } {
  const fixtures = [
    ...Array.from({ length: count }, (_, i) =>
      makeFixture(profile, {
        number: 101 + i,
        name: `Front ${i + 1}`,
        universe: 1,
        address: 1 + i * 3,
      }),
    ),
    ...Array.from({ length: unpatched }, (_, i) =>
      makeFixture(profile, { number: 900 + i, name: `Spare ${i + 1}` }),
    ),
  ];
  return buildRows(fixtures, [profile], []);
}

function Harness(props: {
  rows: { patched: PatchRow[]; unpatched: PatchRow[] };
  onEdit?: (row: PatchRow, field: string, text: string, force: boolean) => Promise<EditResult>;
  canEdit?: boolean;
  onSelect?: (ids: string[]) => void;
}) {
  const [selection, setSelection] = useState<string[]>([]);
  return (
    <PatchTable
      patched={props.rows.patched}
      unpatched={props.rows.unpatched}
      selection={selection}
      onSelectionChange={(ids) => {
        setSelection(ids);
        props.onSelect?.(ids);
      }}
      canEdit={props.canEdit ?? true}
      onEdit={props.onEdit ?? (() => Promise.resolve({ ok: true }))}
    />
  );
}

const rowOf = (name: string) => screen.getByText(name).closest('[role="row"]') as HTMLElement;

describe('PatchTable', () => {
  it('shows patched and unpatched sections with address, span and type', () => {
    render(<Harness rows={rowsFor(2, 1)} />);
    expect(screen.getByText('Patched (2)')).toBeInTheDocument();
    expect(screen.getByText('Not patched (1)')).toBeInTheDocument();
    const row = within(rowOf('Front 2'));
    expect(row.getByText('1.004')).toBeInTheDocument();
    expect(row.getByText('1.006')).toBeInTheDocument();
    expect(row.getByText('Chauvet SlimPAR 56')).toBeInTheDocument();
  });

  it('click, ctrl-click and shift-click select rows', async () => {
    const user = userEvent.setup();
    const seen: string[][] = [];
    render(<Harness rows={rowsFor(5)} onSelect={(ids) => seen.push(ids)} />);
    await user.click(screen.getByText('Front 2'));
    expect(rowOf('Front 2')).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Control>}');
    await user.click(screen.getByText('Front 4'));
    await user.keyboard('{/Control}');
    expect(rowOf('Front 2')).toHaveAttribute('aria-selected', 'true');
    expect(rowOf('Front 4')).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByText('Front 1'));
    await user.keyboard('{Shift>}');
    await user.click(screen.getByText('Front 3'));
    await user.keyboard('{/Shift}');
    expect(seen.at(-1)).toHaveLength(3);
    expect(rowOf('Front 2')).toHaveAttribute('aria-selected', 'true');
    expect(rowOf('Front 5')).toHaveAttribute('aria-selected', 'false');
  });

  it('moves the selection with the arrow keys and selects all with Ctrl+A', async () => {
    const user = userEvent.setup();
    render(<Harness rows={rowsFor(3)} />);
    const grid = screen.getByRole('grid', { name: 'Fixtures' });
    await user.click(screen.getByText('Front 1'));
    grid.focus();
    await user.keyboard('{ArrowDown}');
    expect(rowOf('Front 2')).toHaveAttribute('aria-selected', 'true');
    expect(rowOf('Front 1')).toHaveAttribute('aria-selected', 'false');
    await user.keyboard('{Control>}a{/Control}');
    expect(screen.getAllByRole('row', { selected: true })).toHaveLength(3);
    await user.keyboard('{Escape}');
    expect(screen.queryAllByRole('row', { selected: true })).toHaveLength(0);
  });

  it('edits a name inline: double-click, type, Enter', async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn(() => Promise.resolve<EditResult>({ ok: true }));
    render(<Harness rows={rowsFor(2)} onEdit={onEdit} />);
    await user.dblClick(screen.getByText('Front 1'));
    const input = screen.getByRole('textbox', { name: /Edit Name of Front 1/ });
    await user.clear(input);
    await user.type(input, 'Stage left{Enter}');
    await waitFor(() => expect(onEdit).toHaveBeenCalledTimes(1));
    const [row, field, text, force] = onEdit.mock.calls[0] as unknown as [
      PatchRow,
      string,
      string,
      boolean,
    ];
    expect([row.name, field, text, force]).toEqual(['Front 1', 'name', 'Stage left', false]);
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
  });

  it('Escape cancels an edit without calling onEdit', async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn(() => Promise.resolve<EditResult>({ ok: true }));
    render(<Harness rows={rowsFor(1)} onEdit={onEdit} />);
    await user.dblClick(screen.getByText('Front 1'));
    await user.type(screen.getByRole('textbox'), 'zzz{Escape}');
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('Tab saves and moves to the next cell', async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn(() => Promise.resolve<EditResult>({ ok: true }));
    render(<Harness rows={rowsFor(1)} onEdit={onEdit} />);
    await user.dblClick(screen.getByText('Front 1'));
    await user.type(screen.getByRole('textbox'), 'x{Tab}');
    await waitFor(() => expect(onEdit).toHaveBeenCalled());
    // Tab from name moves on to the address column.
    const next = await screen.findByRole('textbox', { name: /Edit Address of/ });
    expect(next).toHaveValue('1.001');
  });

  it('keeps the editor open and shows the refusal, with a force button for overlaps', async () => {
    const user = userEvent.setup();
    const onEdit = vi
      .fn<(row: PatchRow, field: string, text: string, force: boolean) => Promise<EditResult>>()
      .mockResolvedValueOnce({
        ok: false,
        message: 'Overlap!',
        details: ['101 and 102 share 1.005'],
        canForce: true,
      })
      .mockResolvedValueOnce({ ok: true });
    render(<Harness rows={rowsFor(2)} onEdit={onEdit} />);
    await user.dblClick(screen.getByText('1.004'));
    const input = screen.getByRole('textbox', { name: /Edit Address/ });
    await user.clear(input);
    await user.type(input, '1.002{Enter}');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Overlap!');
    expect(alert).toHaveTextContent('101 and 102 share 1.005');
    await user.click(screen.getByRole('button', { name: 'Double-patch anyway' }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledTimes(2));
    expect(onEdit.mock.calls[1]?.[3]).toBe(true);
    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
  });

  it('does not start editing when the user cannot edit', async () => {
    const user = userEvent.setup();
    render(<Harness rows={rowsFor(1)} canEdit={false} />);
    await user.dblClick(screen.getByText('Front 1'));
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('flags rows that overlap or run past address 512', () => {
    const fixtures = [makeFixture(profile, { number: 1, name: 'Edge', universe: 1, address: 511 })];
    render(<Harness rows={buildRows(fixtures, [profile], [])} />);
    expect(rowOf('Edge')).toHaveAttribute('data-conflict', 'true');
    expect(within(rowOf('Edge')).getByText(/Runs past address 512/)).toBeInTheDocument();
  });

  it('windows large lists: only part of the rows are in the DOM', () => {
    const total = VIRTUALIZE_AFTER + 200;
    render(<Harness rows={rowsFor(total)} />);
    const rendered = screen.getAllByRole('row').length;
    expect(rendered).toBeLessThan(total);
    expect(screen.getByRole('grid')).toHaveAttribute('aria-rowcount', String(total + 1));
    // Scrolling brings later rows into the DOM.
    const grid = screen.getByRole('grid');
    fireEvent.scroll(grid, { target: { scrollTop: 36 * 250 } });
    expect(screen.getByText(`Front ${251}`)).toBeInTheDocument();
  });
});
