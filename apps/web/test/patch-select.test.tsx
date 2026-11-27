import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isBlankPoint } from '../src/lib/blank-click.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { patchPanel } from '../src/panels/patch.js';
import { fixtureSelection } from '../src/state/selection.js';
import { GlobalShortcuts } from '../src/state/shortcuts.js';
import { FakeRig, makeFixture, makeProfile, renderSignedIn } from './rig-helpers.js';

/**
 * Deselecting on the Patch page: Esc, and a click on blank space (the panel's padding, the
 * empty part of the list, the gaps and margins of the grid). Controls, headers, rows and cells
 * keep their own clicks, and the end of a drag does not deselect.
 */

const PatchPanel = patchPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile();
const f1 = makeFixture(profile, { number: 101, name: 'Front 1', universe: 1, address: 1 });
const f2 = makeFixture(profile, { number: 102, name: 'Front 2', universe: 1, address: 10 });

function rig() {
  const r = new FakeRig();
  r.profiles = [profile];
  r.fixtures = [f1, f2];
  return r;
}

const VIEW_KEY = 'beacon.patch.view';

function setView(view: 'grid' | 'list') {
  globalThis.localStorage.setItem(VIEW_KEY, view);
}

beforeEach(() => fixtureSelection.set([f1.id]));
afterEach(() => {
  fixtureSelection.clear();
  globalThis.localStorage.removeItem(VIEW_KEY);
});

describe('isBlankPoint', () => {
  it('is true only for a marked container, not its children', () => {
    const outer = document.createElement('div');
    outer.setAttribute('data-blank', '');
    const inner = outer.appendChild(document.createElement('button'));
    expect(isBlankPoint({ target: outer, clientX: 1, clientY: 1 })).toBe(true);
    expect(isBlankPoint({ target: inner, clientX: 1, clientY: 1 })).toBe(false);
    expect(isBlankPoint({ target: null, clientX: 1, clientY: 1 })).toBe(false);
  });

  it('ignores a click on the scrollbar of a scroller', () => {
    const el = document.createElement('div');
    el.setAttribute('data-blank', '');
    Object.defineProperty(el, 'clientWidth', { value: 90 });
    Object.defineProperty(el, 'clientHeight', { value: 100 });
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect;
    expect(isBlankPoint({ target: el, clientX: 50, clientY: 50 })).toBe(true);
    expect(isBlankPoint({ target: el, clientX: 95, clientY: 50 })).toBe(false);
    expect(isBlankPoint({ target: el, clientX: 50, clientY: 100 })).toBe(false);
  });
});

describe('Patch page: Esc', () => {
  it('clears the selection, also with a list of results in the page', async () => {
    renderSignedIn(
      <>
        <GlobalShortcuts />
        <PatchPanel {...panelProps} />
        <div role="listbox" aria-label="Results" />
      </>,
      { rig: rig() },
    );
    await screen.findByTestId('patch-grid');
    expect(fixtureSelection.get()).toEqual([f1.id]);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([]));
  });

  it('leaves the selection alone while a dialog is open, or while typing', async () => {
    const user = userEvent.setup();
    renderSignedIn(
      <>
        <GlobalShortcuts />
        <PatchPanel {...panelProps} />
        <input aria-label="Type here" />
      </>,
      { rig: rig() },
    );
    await screen.findByTestId('patch-grid');
    await user.click(screen.getByLabelText('Type here'));
    await user.keyboard('{Escape}');
    expect(fixtureSelection.get()).toEqual([f1.id]);
    // The delete confirmation takes the Escape that closes it, not the selection with it.
    await user.click(screen.getByRole('button', { name: /^101 Front 1/ }));
    await user.keyboard('{Delete}');
    const dialog = await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(fixtureSelection.get()).toEqual([f1.id]);
    // With nothing else open, one more Escape deselects.
    await user.click(screen.getByRole('button', { name: /^101 Front 1/ }));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(fixtureSelection.get()).toEqual([]));
  });
});

describe('Patch page: a click on blank space deselects', () => {
  it('in the grid: the margin around the cells, the gaps between them, the panel padding', async () => {
    setView('grid');
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rig() });
    const grid = await screen.findByTestId('patch-grid');
    const tabpanel = screen.getByRole('tabpanel');

    // A fixture, a cell, a tab and a button keep their own meaning.
    await userEvent.click(screen.getByRole('tab', { name: /Universe 1/ }));
    expect(fixtureSelection.get()).toEqual([f1.id]);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(fixtureSelection.get()).toEqual([f1.id]);

    // The gap between two cells is the grid element itself.
    await userEvent.click(tabpanel);
    expect(fixtureSelection.get()).toEqual([]);

    fixtureSelection.set([f1.id]);
    await userEvent.click(tabpanel.parentElement as HTMLElement); // the scroll area's margin
    expect(fixtureSelection.get()).toEqual([]);

    fixtureSelection.set([f1.id]);
    await userEvent.click(grid); // the space between the tabs, status line and grid
    expect(fixtureSelection.get()).toEqual([]);

    fixtureSelection.set([f1.id]);
    await userEvent.click(screen.getByTestId('patch-panel')); // the panel's padding
    expect(fixtureSelection.get()).toEqual([]);
  });

  it('in the list: below the rows, but not on a row, a header or a column heading', async () => {
    setView('list');
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rig() });
    const table = await screen.findByRole('grid', { name: 'Fixtures' });

    await userEvent.click(screen.getByRole('columnheader', { name: 'Name' }));
    expect(fixtureSelection.get()).toEqual([f1.id]);

    // Empty space in the scroll area, under the last row.
    await userEvent.click(table);
    expect(fixtureSelection.get()).toEqual([]);

    fixtureSelection.set([f1.id]);
    await userEvent.click(table.firstElementChild as HTMLElement);
    expect(fixtureSelection.get()).toEqual([]);

    // A row selects its own fixture instead.
    await userEvent.click(screen.getByRole('row', { name: /Front 2/ }));
    expect(fixtureSelection.get()).toEqual([f2.id]);
  });

  it('not with a modifier key, and not when the pointer was dragged across', async () => {
    setView('grid');
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: rig() });
    await screen.findByTestId('patch-grid');
    const panel = screen.getByTestId('patch-panel');

    const user = userEvent.setup();
    await user.keyboard('{Control>}');
    await user.click(panel);
    await user.keyboard('{/Control}');
    expect(fixtureSelection.get()).toEqual([f1.id]);

    // Press on blank, release 40px away (a drag or a text selection ended).
    act(() => {
      fireEvent.pointerDown(panel, { clientX: 10, clientY: 10 });
    });
    fireEvent.click(panel, { clientX: 50, clientY: 10 });
    expect(fixtureSelection.get()).toEqual([f1.id]);

    // Press on a control, release on blank: not a blank click either.
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Undo' }), {
      clientX: 10,
      clientY: 10,
    });
    fireEvent.click(panel, { clientX: 10, clientY: 10 });
    expect(fixtureSelection.get()).toEqual([f1.id]);

    // A plain click without a drag does clear it.
    fireEvent.pointerDown(panel, { clientX: 10, clientY: 10 });
    fireEvent.click(panel, { clientX: 11, clientY: 10 });
    expect(fixtureSelection.get()).toEqual([]);
  });
});
