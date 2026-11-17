import type { Fixture } from '@beacon/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { useAuth } from '../src/api/session.js';
import {
  commandFor,
  commonValue,
  editFor,
  formatNumber,
  parseField,
  patchSummary,
} from '../src/lib/inspector.js';
import { fixtureInspectorPanel } from '../src/panels/fixture-inspector.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeSocket, fakeClient, makeMe, renderWithProviders } from './helpers.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

const profile = makeProfile(['Pan', 'Tilt', 'Dimmer']);
const a = makeFixture(profile, 101, { name: 'Spot A', invertPan: true, tags: ['front'] });
const b = makeFixture(profile, 102, {
  name: 'Spot B',
  invertPan: false,
  position: { x: 3, y: 2, z: 5 },
  tags: ['front'],
});
const c = makeFixture(profile, 103, { name: 'Spot C', position: { x: 4, y: 9, z: 5 } });

afterEach(() => fixtureSelection.clear());

describe('commonValue', () => {
  it('returns the shared value or reports mixed', () => {
    expect(commonValue([a, b], (f) => f.position.y)).toEqual({ mixed: false, value: 2 });
    expect(commonValue([a, b], (f) => f.position.x)).toEqual({ mixed: true });
    expect(commonValue([a, b], (f) => f.invertPan)).toEqual({ mixed: true });
    expect(commonValue([], (f: Fixture) => f.name)).toEqual({ mixed: true });
  });
});

describe('parseField', () => {
  const context = { all: [a, b, c], selected: [a] };

  it('validates names', () => {
    expect(parseField('name', '  ', context)).toMatchObject({ ok: false });
    expect(parseField('name', ' Wash ', context)).toEqual({ ok: true, value: 'Wash' });
    expect(parseField('name', 'x'.repeat(201), context)).toMatchObject({ ok: false });
  });

  it('validates numbers: integer, positive and not used by another fixture', () => {
    expect(parseField('number', '201', context)).toEqual({ ok: true, value: 201 });
    expect(parseField('number', '101', context)).toEqual({ ok: true, value: 101 });
    const taken = parseField('number', '102', context);
    expect(taken).toMatchObject({
      ok: false,
      error: { key: 'inspector.errors.numberTaken', params: { number: 102, name: 'Spot B' } },
    });
    expect(parseField('number', '1.5', context)).toMatchObject({ ok: false });
    expect(parseField('number', '0', context)).toMatchObject({ ok: false });
    expect(parseField('number', 'abc', context)).toMatchObject({ ok: false });
  });

  it('parses positions, tags and notes', () => {
    expect(parseField('position.x', '1,25', context)).toEqual({ ok: true, value: 1.25 });
    expect(parseField('position.z', '', context)).toMatchObject({ ok: false });
    expect(parseField('position.z', '99999', context)).toMatchObject({ ok: false });
    expect(parseField('tags', ' a, b ,a,, ', context)).toEqual({ ok: true, value: ['a', 'b'] });
    expect(parseField('tags', ' ', context)).toEqual({ ok: true, value: null });
    expect(parseField('notes', '', context)).toEqual({ ok: true, value: null });
    expect(parseField('notes', 'x'.repeat(2001), context)).toMatchObject({ ok: false });
  });
});

describe('commands', () => {
  it('builds bulk update and move inputs for every selected fixture', () => {
    expect(commandFor(editFor('invertPan', true), ['x', 'y'])).toEqual({
      name: 'fixture.update',
      input: {
        updates: [
          { id: 'x', invertPan: true },
          { id: 'y', invertPan: true },
        ],
      },
    });
    expect(commandFor(editFor('position.z', 6), ['x', 'y'])).toEqual({
      name: 'fixture.move',
      input: {
        moves: [
          { id: 'x', position: { z: 6 } },
          { id: 'y', position: { z: 6 } },
        ],
      },
    });
    expect(commandFor(editFor('rotation.z', 90), ['x']).input).toEqual({
      moves: [{ id: 'x', rotation: { z: 90 } }],
    });
  });

  it('summarises the patch and formats numbers', () => {
    const patched = makeFixture(profile, 1, { patch: { universe: 2, address: 10 } });
    expect(patchSummary(patched, profile)).toEqual({
      universe: 2,
      address: 10,
      end: 12,
      footprint: 3,
    });
    expect(patchSummary(a, profile)).toBeNull();
    expect(formatNumber(1.23456)).toBe('1.235');
    expect(formatNumber(2)).toBe('2');
  });
});

/** Position axes are labelled "X (m)"; rotation axes "X (°)". */
function axis(label: 'X' | 'Y' | 'Z'): HTMLElement {
  return screen.getByLabelText(`${label} (m)`);
}

const panelProps = {} as PanelProps;

function Authed({ children }: { children: ReactNode }) {
  const { state } = useAuth();
  return state.status === 'authenticated' ? <>{children}</> : null;
}

function setup(role: 'admin' | 'operator' = 'admin') {
  let fixtures = [a, b, c];
  const command = vi.fn((def: { name: string }, input: { updates?: { id: string }[] }) => {
    if (def.name === 'fixture.update') {
      const ids = new Set((input.updates ?? []).map((u) => u.id));
      return Promise.resolve({
        fixtures: fixtures.filter((f) => ids.has(f.id)),
        warnings: ['Universe 3 has no output configured'],
      });
    }
    return Promise.resolve({ ids: [] });
  });
  const client = fakeClient({
    me: () => Promise.resolve(makeMe(role)),
    request: (_method: string, path: string) =>
      Promise.resolve(path === '/fixtures' ? fixtures : path === '/profiles' ? [profile] : []),
    command,
  });
  const Panel = fixtureInspectorPanel.component;
  renderWithProviders(
    <Authed>
      <Panel {...panelProps} />
    </Authed>,
    { client, socket: new FakeSocket() },
  );
  return {
    command,
    setFixtures: (next: Fixture[]) => {
      fixtures = next;
    },
  };
}

describe('Fixture Inspector panel', () => {
  it('prompts to select something when nothing is selected', async () => {
    setup();
    expect(await screen.findByText(/Select one or more fixtures/)).toBeInTheDocument();
  });

  it('shows every field of a single fixture and its read-only summary', async () => {
    setup();
    act(() => fixtureSelection.set([a.id]));
    expect(await screen.findByRole('heading', { name: '101 Spot A' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Spot A');
    expect(screen.getByLabelText('Number')).toHaveValue('101');
    expect(axis('X')).toHaveValue('101');
    expect(axis('Y')).toHaveValue('2');
    expect(axis('Z')).toHaveValue('5');
    expect(screen.getByLabelText('Z (°)')).toBeInTheDocument();
    expect(screen.getByLabelText('Invert pan')).toBeChecked();
    expect(screen.getByLabelText('Invert tilt')).not.toBeChecked();
    expect(screen.getByLabelText('Tags')).toHaveValue('front');
    expect(screen.getByText('Acme Spot')).toBeInTheDocument();
    expect(screen.getByText('Standard')).toBeInTheDocument();
    expect(screen.getByText('Unpatched')).toBeInTheDocument();
  });

  it('edits one fixture: validates, sends fixture.update and toasts warnings', async () => {
    const { command } = setup();
    act(() => fixtureSelection.set([a.id]));
    const name = await screen.findByLabelText('Name');
    const user = userEvent.setup();

    // Empty name is refused with a message and nothing is sent.
    await user.clear(name);
    await user.tab();
    expect(await screen.findByText('The name cannot be empty.')).toBeInTheDocument();
    expect(command).not.toHaveBeenCalled();

    await user.type(name, 'Front Spot');
    await user.tab();
    await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    expect(command.mock.calls[0]?.[0]).toMatchObject({ name: 'fixture.update' });
    expect(command.mock.calls[0]?.[1]).toEqual({ updates: [{ id: a.id, name: 'Front Spot' }] });
    expect(await screen.findByText('Universe 3 has no output configured')).toBeInTheDocument();
  });

  it('rejects a fixture number that another fixture uses', async () => {
    const { command } = setup();
    act(() => fixtureSelection.set([a.id]));
    const number = await screen.findByLabelText('Number');
    const user = userEvent.setup();
    await user.clear(number);
    await user.type(number, '102');
    await user.tab();
    expect(await screen.findByText('Number 102 is already used by "Spot B".')).toBeInTheDocument();
    expect(command).not.toHaveBeenCalled();
  });

  it('moves a fixture through fixture.move when a position is edited', async () => {
    const { command } = setup();
    act(() => fixtureSelection.set([a.id]));
    const user = userEvent.setup();
    const y = await screen.findByLabelText('Y (m)');
    await user.clear(y);
    await user.type(y, '4.5{Enter}');
    await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    expect(command.mock.calls[0]?.[0]).toMatchObject({ name: 'fixture.move' });
    expect(command.mock.calls[0]?.[1]).toEqual({
      moves: [{ id: a.id, position: { y: 4.5 } }],
    });
  });

  it('multi-select shows common values, mixed values as a dash, and edits all', async () => {
    const { command } = setup();
    act(() => fixtureSelection.set([a.id, b.id]));
    expect(await screen.findByRole('heading', { name: '2 fixtures selected' })).toBeInTheDocument();

    // Same y on both, different x and name.
    expect(axis('Y')).toHaveValue('2');
    const x = axis('X');
    expect(x).toHaveValue('');
    expect(x).toHaveAttribute('placeholder', '—');
    expect(screen.getByLabelText('Name')).toHaveValue('');
    expect(screen.getByLabelText('Name')).toHaveAttribute('placeholder', '—');
    // Tags are the same on both; invert pan differs (indeterminate); the number cannot be bulk edited.
    expect(screen.getByLabelText('Tags')).toHaveValue('front');
    const invertPan = screen.getByLabelText<HTMLInputElement>('Invert pan');
    expect(invertPan.indeterminate).toBe(true);
    expect(screen.getByLabelText('Number')).toBeDisabled();

    const user = userEvent.setup();
    await user.type(x, '7{Enter}');
    await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
    expect(command.mock.calls[0]?.[1]).toEqual({
      moves: [
        { id: a.id, position: { x: 7 } },
        { id: b.id, position: { x: 7 } },
      ],
    });

    await user.click(invertPan);
    await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
    expect(command.mock.calls[1]?.[1]).toEqual({
      updates: [
        { id: a.id, invertPan: true },
        { id: b.id, invertPan: true },
      ],
    });
  });

  it('leaving a mixed field untouched sends nothing', async () => {
    const { command } = setup();
    act(() => fixtureSelection.set([a.id, b.id]));
    const user = userEvent.setup();
    const name = await screen.findByLabelText('Name');
    await user.click(name);
    await user.tab();
    expect(command).not.toHaveBeenCalled();
  });

  it('is read-only without patch.edit', async () => {
    setup('operator');
    act(() => fixtureSelection.set([a.id]));
    expect(await screen.findByText('Read only')).toBeInTheDocument();
    const region = screen.getByLabelText('Name').closest('section');
    expect(region).not.toBeNull();
    expect(within(region as HTMLElement).getByLabelText('Name')).toBeDisabled();
    expect(screen.getByLabelText('Invert pan')).toBeDisabled();
  });

  it('follows the shared selection store', async () => {
    setup();
    act(() => fixtureSelection.set([a.id]));
    expect(await screen.findByRole('heading', { name: '101 Spot A' })).toBeInTheDocument();
    act(() => fixtureSelection.set([b.id]));
    expect(await screen.findByRole('heading', { name: '102 Spot B' })).toBeInTheDocument();
    act(() => fixtureSelection.clear());
    expect(await screen.findByText(/Select one or more fixtures/)).toBeInTheDocument();
  });
});
