import { venuePlanSchema } from '@beacon/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { useAuth } from '../src/api/session.js';
import { plan2dPanel } from '../src/panels/plan2d.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const profile = makeProfile(['Dimmer', 'ColorAdd_R']);
const placed = makeFixture(profile, 1, { name: 'Front L', position: { x: -2, y: 3, z: 5 } });
const placedB = makeFixture(profile, 2, { name: 'Front R', position: { x: 2, y: 3, z: 5 } });
const loose = makeFixture(profile, 3, { name: 'Loose', position: { x: 0, y: 0, z: 0 } });

beforeAll(() => {
  // jsdom has no canvas or layout: stub what the plan needs.
  const context = new Proxy(
    {},
    {
      get: (_target, key) => (key === 'canvas' ? {} : () => ({ width: 10 })),
      set: () => true,
    },
  );
  HTMLCanvasElement.prototype.getContext = (() => context) as never;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => fixtureSelection.clear());

const panelProps = {} as PanelProps;

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

const emptyProgrammer = {
  selection: [],
  stepping: null,
  values: {},
  effects: [],
  mode: 'live',
  highlight: false,
  programEffects: [],
};

function setup(
  role: 'admin' | 'operator' = 'admin',
  programmer: object = emptyProgrammer,
  groups: object[] = [],
) {
  const client = fakeClient({
    me: () => Promise.resolve(makeMe(role)),
    request: (_method: string, path: string) =>
      Promise.resolve(
        path === '/fixtures'
          ? [placed, placedB, loose]
          : path === '/programmer'
            ? programmer
            : path === '/profiles'
              ? [profile]
              : path === '/history'
                ? { undo: [], redo: [] }
                : path === '/groups'
                  ? groups
                  : path === '/room-objects'
                    ? []
                    : venuePlanSchema.parse({}),
      ),
    command: vi.fn(() => Promise.resolve({})),
  });
  const Panel = plan2dPanel.component;
  renderWithProviders(
    <Authed>
      <Panel {...panelProps} />
    </Authed>,
    { client, socket: new FakeSocket() },
  );
  return client;
}

describe('Plan2d panel: fixtures Live is holding', () => {
  const held = {
    ...emptyProgrammer,
    values: { [placed.id]: { Dimmer: { kind: 'raw', value: 1 } } },
  };

  it('marks them in the hidden readout and says how many in a legend', async () => {
    setup('admin', held);
    const chip = await screen.findByTestId('plan-live-held');
    expect(chip).toHaveTextContent('Live is holding 1 fixture');
    expect(chip).toHaveAttribute('title', expect.stringContaining('priority over cues'));
    const readout = screen.getByTestId('plan-fixture-state');
    expect(readout.querySelector(`[data-fixture-id="${placed.id}"]`)).toHaveAttribute(
      'data-live-held',
      'true',
    );
    expect(readout.querySelector(`[data-fixture-id="${placedB.id}"]`)).not.toHaveAttribute(
      'data-live-held',
    );
  });

  it('shows no legend when Live holds nothing', async () => {
    setup();
    await screen.findByTestId('plan-view-label');
    expect(screen.queryByTestId('plan-live-held')).toBeNull();
  });
});

describe('Plan2d panel', () => {
  it('is registered for show.view', () => {
    expect(plan2dPanel.id).toBe('plan2d');
    expect(plan2dPanel.permission).toBe('show.view');
  });

  it('renders the canvas and the view label; the unplaced drawer waits for Edit layout', async () => {
    setup();
    expect(await screen.findByLabelText('2D plan of the stage')).toBeInTheDocument();
    expect(screen.getByTestId('plan-view-label')).toHaveTextContent('On stage');
    // There is no Live / Preview switch any more: the view follows what is edited.
    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
    // The plan has no lock any more, and no drawer outside Edit layout.
    expect(screen.queryByTestId('plan-lock-toggle')).toBeNull();
    expect(screen.queryByLabelText('Unplaced fixtures')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Unplaced/ })).toBeNull();
    fireEvent.click(await screen.findByTestId('plan-layout-toggle'));
    // Only the fixture at exactly (0, 0, 0) is unplaced; the drawer opens as there is one.
    expect(await screen.findByLabelText('Unplaced fixtures')).toHaveTextContent('Loose');
    expect(screen.getByLabelText('Unplaced fixtures')).not.toHaveTextContent('Front L');
    // It can be closed and opened again from its button.
    const toggle = screen.getByRole('button', { name: 'Unplaced (1)' });
    fireEvent.click(toggle);
    expect(screen.queryByLabelText('Unplaced fixtures')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByLabelText('Unplaced fixtures')).toBeInTheDocument();
  });

  it('starts on Box select, listed first, and the tool can be changed', async () => {
    setup();
    await screen.findByLabelText('2D plan of the stage');
    const group = screen.getByRole('group', { name: 'Pointer tool' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons[0]).toHaveAccessibleName(/^Box select/);
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true');
    expect(buttons[1]).toHaveAccessibleName(/^Pan and select/);
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'false');
    // The box tool's tip says how to pan.
    expect(buttons[0]).toHaveAccessibleName(/Space/);
    fireEvent.click(buttons[1]!);
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'true');
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps Space for panning: the canvas takes the key so the page does not scroll', async () => {
    setup();
    const wrap = await screen.findByLabelText('2D plan of the stage');
    expect(fireEvent.keyDown(wrap, { key: ' ' })).toBe(false);
    expect(fireEvent.keyUp(wrap, { key: ' ' })).toBe(true);
  });

  it('Ctrl+A selects every placed fixture into the shared selection', async () => {
    setup();
    const canvas = await screen.findByLabelText('2D plan of the stage');
    fireEvent.keyDown(canvas, { key: 'a', ctrlKey: true });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([placed.id, placedB.id]));
    expect(await screen.findByText('2 selected')).toBeInTheDocument();
    fireEvent.keyDown(canvas, { key: 'Escape' });
    await waitFor(() => expect(fixtureSelection.get()).toEqual([]));
  });

  it('follows a selection made elsewhere, such as the patch', async () => {
    setup();
    await screen.findByLabelText('2D plan of the stage');
    act(() => fixtureSelection.set([placed.id]));
    expect(await screen.findByText('1 selected')).toBeInTheDocument();
  });

  it('gives roles without patch.edit no settings, no Edit layout and no arrange tools', async () => {
    setup('operator');
    await screen.findByLabelText('2D plan of the stage');
    expect(screen.queryByRole('button', { name: 'Plan settings' })).not.toBeInTheDocument();
    act(() => fixtureSelection.set([placed.id, placedB.id]));
    expect(await screen.findByText('2 selected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Align left' })).not.toBeInTheDocument();
  });

  it('hides the arrange tools outside Edit layout and enables them there for two fixtures', async () => {
    setup('admin');
    await screen.findByLabelText('2D plan of the stage');
    expect(await screen.findByRole('button', { name: 'Plan settings' })).toBeInTheDocument();
    act(() => fixtureSelection.set([placed.id, placedB.id]));
    expect(await screen.findByText('2 selected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Align left' })).not.toBeInTheDocument();
    const toggle = screen.getByTestId('plan-layout-toggle');
    fireEvent.click(toggle);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Align left' })).toBeEnabled());
    // Selecting one fixture leaves them off.
    act(() => fixtureSelection.set([placed.id]));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Align left' })).toBeDisabled());
    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: 'Align left' })).not.toBeInTheDocument();
  });

  it('says to turn on Edit layout when a nudge key is refused, at most once in a while', async () => {
    setup('admin');
    const canvas = await screen.findByLabelText('2D plan of the stage');
    act(() => fixtureSelection.set([placed.id]));
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    fireEvent.keyDown(canvas, { key: 'ArrowRight' });
    expect(await screen.findAllByText('Turn on Edit layout to move fixtures.')).toHaveLength(1);
  });

  it('has Edit layout for editors: a palette of tools and a properties panel', async () => {
    setup('admin');
    await screen.findByLabelText('2D plan of the stage');
    const toggle = await screen.findByTestId('plan-layout-toggle');
    expect(toggle).toHaveTextContent('Edit layout');
    expect(screen.queryByTestId('room-palette')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByTestId('room-palette')).toBeInTheDocument();
    expect(screen.getByTestId('room-panel')).toBeInTheDocument();
    // Select is the tool to begin with; picking another one shows how to use it.
    expect(screen.getByTestId('room-tool-select')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('room-tool-truss'));
    expect(screen.getByTestId('room-tool-truss')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('room-tip')).toHaveTextContent(/Drag on the plan/);
    expect(screen.getByRole('button', { name: 'Person' })).toBeInTheDocument();
    // Undo and Redo wait for something to undo.
    expect(screen.getByTestId('room-undo')).toBeDisabled();
    // Back to normal use: the palette goes away.
    fireEvent.click(toggle);
    expect(screen.queryByTestId('room-palette')).not.toBeInTheDocument();
  });

  it('shows a group dragged from the Groups panel, in Edit layout only', async () => {
    const group = {
      id: 'g1',
      number: 1,
      name: 'Front',
      members: [{ kind: 'fixture', id: placed.id }],
      fixtureIds: [placed.id],
    };
    const client = setup('admin', emptyProgrammer, [group]);
    await screen.findByLabelText('2D plan of the stage');
    const body = await screen.findByTestId('plan-body');
    const dragged = {
      types: ['application/x-beacon-group'],
      getData: () => 'g1',
      dropEffect: 'none',
    };
    const iconPlaces = () =>
      (client.command as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([def]) => (def as { name: string }).name === 'group.iconPlace',
      );
    // Outside Edit layout nothing is taken.
    fireEvent.drop(body, { dataTransfer: dragged });
    expect(iconPlaces()).toHaveLength(0);
    fireEvent.click(screen.getByTestId('plan-layout-toggle'));
    await screen.findByTestId('room-palette');
    fireEvent.drop(body, { dataTransfer: dragged });
    await waitFor(() => expect(iconPlaces()).toHaveLength(1));
    expect((iconPlaces()[0] as unknown[])[1]).toMatchObject({ groupId: 'g1' });
  });

  it('gives read-only roles no Edit layout', async () => {
    setup('operator');
    await screen.findByLabelText('2D plan of the stage');
    expect(screen.queryByTestId('plan-layout-toggle')).not.toBeInTheDocument();
  });
});
