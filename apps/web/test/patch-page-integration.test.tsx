import { createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PATCH_DND_TYPE } from '../src/lib/patch-dnd.js';
import type { PatchDragPayload } from '../src/lib/patch-dnd.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { patchPanel } from '../src/panels/patch.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeRig, makeFixture, makeProfile, renderSignedIn } from './rig-helpers.js';

const PatchPanel = patchPanel.component;
const panelProps = {} as PanelProps;

const profile = makeProfile();
const libraryProfile = makeProfile({ manufacturer: 'Chauvet DJ', model: 'Rogue', shortName: 'R2' });
const f1 = makeFixture(profile, { number: 101, name: 'Front 1', universe: 1, address: 1 });
const f2 = makeFixture(profile, { number: 102, name: 'Front 2', universe: 1, address: 10 });
const spare = makeFixture(profile, { number: 200, name: 'Spare' });

function rig() {
  const r = new FakeRig();
  r.profiles = [profile];
  r.fixtures = [f1, f2, spare];
  return r;
}

const cell = (container: HTMLElement, address: number) =>
  container.querySelector<HTMLElement>(`[data-address="${address}"]`)!;

function dropOn(target: HTMLElement, payload: PatchDragPayload) {
  const event = createEvent.drop(target);
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      types: [PATCH_DND_TYPE],
      getData: (type: string) => (type === PATCH_DND_TYPE ? JSON.stringify(payload) : ''),
      dropEffect: 'none',
    },
  });
  fireEvent(target, event);
}

beforeEach(() => fixtureSelection.clear());

describe('Patch page: the grid inside the Patch panel', () => {
  it('is the default view, with a tab per universe, and shows the fixtures', async () => {
    const r = rig();
    r.fixtures = [
      ...r.fixtures,
      makeFixture(profile, { number: 300, name: 'Far', universe: 2, address: 5 }),
    ];
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: r });
    expect(await screen.findByTestId('patch-grid')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
      expect.stringContaining('Universe 1'),
      expect.stringContaining('Universe 2'),
    ]);
    expect(screen.getByRole('button', { name: /^101 Front 1/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not patched (1)' })).toBeInTheDocument();
  });

  it('selects through the shared selection', async () => {
    const user = userEvent.setup();
    const { container } = renderSignedIn(<PatchPanel {...panelProps} />, { rig: rig() });
    await screen.findByTestId('patch-grid');
    await user.click(cell(container, 11));
    expect(fixtureSelection.get()).toEqual([f2.id]);
    fixtureSelection.set([f1.id]);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^101 Front 1/ })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
  });

  it('deletes the selection from the toolbar after confirming, and undoes it', async () => {
    const user = userEvent.setup();
    const r = rig();
    r.history = { undo: [{ id: 'h1', summary: 'Delete fixtures', at: 'now' }], redo: [] };
    const { container } = renderSignedIn(<PatchPanel {...panelProps} />, { rig: r });
    await screen.findByTestId('patch-grid');
    await user.click(cell(container, 1));
    await user.keyboard('{Control>}');
    await user.click(cell(container, 10));
    await user.keyboard('{/Control}');
    expect(screen.queryByTestId('patch-selection-bar')).toBeNull();
    const toolbar = screen.getByRole('toolbar', { name: 'Patch tools' });
    expect(toolbar).toHaveTextContent('2 selected');
    await user.click(within(toolbar).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(r.callsOf('fixture.delete')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(r.callsOf('fixture.delete')).toHaveLength(1));
    expect(r.callsOf('fixture.delete')[0]?.input).toEqual({ ids: [f1.id, f2.id] });
    expect(fixtureSelection.get()).toEqual([]);
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(r.callsOf('undo')).toHaveLength(1));
  });

  it('deletes with the Delete key, only after a confirmation', async () => {
    const user = userEvent.setup();
    const r = rig();
    renderSignedIn(<PatchPanel {...panelProps} />, { rig: r });
    const back = await screen.findByRole('button', { name: /^102 Front 2/ });
    back.focus();
    await user.keyboard('{Delete}');
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('102 Front 2');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(r.callsOf('fixture.delete')).toHaveLength(0);
  });

  it('Patch selected… (the toolbar) opens the sequential patch dialog for the selection', async () => {
    const user = userEvent.setup();
    const { container } = renderSignedIn(<PatchPanel {...panelProps} />, { rig: rig() });
    await screen.findByTestId('patch-grid');
    await user.click(cell(container, 1));
    await user.click(
      within(screen.getByRole('toolbar', { name: 'Patch tools' })).getByRole('button', {
        name: 'Patch selected…',
      }),
    );
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('drags a fixture to a new address with the same command as the table', async () => {
    const r = rig();
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        return this.getAttribute('role') === 'tabpanel'
          ? ({ left: 0, top: 0, width: 702, height: 350, right: 702, bottom: 350 } as DOMRect)
          : ({ left: 0, top: 0, width: 0, height: 0 } as DOMRect);
      });
    const { container } = renderSignedIn(<PatchPanel {...panelProps} />, { rig: r });
    await screen.findByTestId('patch-grid');
    const from = cell(container, 10);
    // Address 10 is (row 0, column 9); address 70 is (row 2, column 5).
    fireEvent.pointerDown(from, { button: 0, pointerId: 1, clientX: 9 * 22 + 10, clientY: 10 });
    fireEvent.pointerMove(from, { pointerId: 1, clientX: 5 * 22 + 10, clientY: 2 * 22 + 10 });
    fireEvent.pointerUp(from, { pointerId: 1, clientX: 5 * 22 + 10, clientY: 2 * 22 + 10 });
    await waitFor(() => expect(r.callsOf('fixture.patch')).toHaveLength(1));
    expect(r.callsOf('fixture.patch')[0]?.input).toEqual({
      assignments: [{ id: f2.id, universe: 1, address: 70 }],
      allowOverlap: false,
    });
    rect.mockRestore();
  });

  it('patches an unpatched fixture dropped on an address', async () => {
    const r = rig();
    const { container } = renderSignedIn(<PatchPanel {...panelProps} />, { rig: r });
    await screen.findByTestId('patch-grid');
    dropOn(cell(container, 100), { kind: 'fixture', id: spare.id });
    await waitFor(() => expect(r.callsOf('fixture.patch')).toHaveLength(1));
    expect(r.callsOf('fixture.patch')[0]?.input).toEqual({
      assignments: [{ id: spare.id, universe: 1, address: 100 }],
      allowOverlap: false,
    });
  });

  it('patches a library type dropped on an address: adds the profile, then one fixture there', async () => {
    const r = rig();
    const KEY = 'ofl/chauvet-dj/rogue';
    r.library.entries = [
      {
        key: KEY,
        source: 'ofl',
        manufacturer: 'Chauvet DJ',
        model: 'Rogue',
        categories: [],
        modes: [{ name: '3-channel', footprint: 3 }],
      },
    ];
    r.library.details[KEY] = { key: KEY, source: 'ofl', profile: libraryProfile };
    const added = makeFixture(libraryProfile, {
      number: 201,
      name: 'R2 201',
      universe: 1,
      address: 100,
    });
    r.on('profile.add', () => ({ profile: libraryProfile, created: true }));
    r.on('fixture.add', () => ({ fixtures: [added] }));
    const { container } = renderSignedIn(<PatchPanel {...panelProps} />, { rig: r });
    await screen.findByTestId('patch-grid');
    dropOn(cell(container, 100), {
      kind: 'profile',
      choice: { kind: 'library', key: KEY },
      modeIndex: 1,
    });
    await waitFor(() => expect(r.callsOf('fixture.add')).toHaveLength(1));
    expect(r.callsOf('profile.add')).toHaveLength(1);
    expect(r.callsOf('fixture.add')[0]?.input).toMatchObject({
      profileId: libraryProfile.id,
      modeId: libraryProfile.modes[1]?.id,
      count: 1,
      universe: 1,
      startAddress: 100,
      name: 'R2 {n}',
    });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([added.id]));
  });

  it('gives read-only users the grid without editing', async () => {
    const user = userEvent.setup();
    const { container } = renderSignedIn(<PatchPanel {...panelProps} />, {
      rig: rig(),
      role: 'operator',
    });
    await screen.findByTestId('patch-grid');
    await user.click(cell(container, 1));
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Patch selected…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add fixtures' })).toBeNull();
    await user.dblClick(cell(container, 1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
