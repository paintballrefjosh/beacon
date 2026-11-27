import type { Snapshot } from '@beacon/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { dayPartOf, headlineKind, latestServicePoint } from '../src/lib/restore-points.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { showsPanel } from '../src/panels/shows.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

const panelProps = {} as PanelProps;
const SHOW = '00000000-0000-4000-8000-0000000000a1';

/** A local time today, as the ISO timestamp the server stores. */
const today = (hour: number, minute = 0): string => {
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
};
const daysAgo = (days: number, hour: number): string => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hour, 0, 0, 0);
  return date.toISOString();
};

let seq = 0;
const snapshot = (fields: Partial<Snapshot> & Pick<Snapshot, 'name' | 'createdAt'>): Snapshot =>
  ({
    id: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    showId: SHOW,
    kind: 'manual',
    ...fields,
  }) as Snapshot;

describe('restore point helpers', () => {
  it('names the part of the day', () => {
    expect(dayPartOf(new Date(2026, 10, 22, 9, 2))).toBe('morning');
    expect(dayPartOf(new Date(2026, 10, 22, 12, 0))).toBe('afternoon');
    expect(dayPartOf(new Date(2026, 10, 22, 17, 30))).toBe('evening');
  });

  it('says "this morning" only for a restore point from earlier today', () => {
    const now = new Date(2026, 10, 22, 11, 30);
    expect(headlineKind(new Date(2026, 10, 22, 9, 2).toISOString(), now)).toBe('morning');
    expect(headlineKind(new Date(2026, 10, 21, 9, 2).toISOString(), now)).toBe('earlier');
  });

  it('offers the newest automatic "before service" restore point of the open show', () => {
    const older = snapshot({
      name: 'Before service · Sun 8:00 AM',
      kind: 'auto',
      reason: 'service',
      createdAt: daysAgo(7, 8),
    });
    const newer = snapshot({
      name: 'Before service · Sun 9:02 AM',
      kind: 'auto',
      reason: 'service',
      createdAt: today(9, 2),
    });
    const others = [
      snapshot({ name: 'Manual', createdAt: today(10) }),
      snapshot({
        name: 'Before Planning Center import',
        kind: 'auto',
        reason: 'import',
        createdAt: today(10),
      }),
      snapshot({
        name: 'Before service',
        kind: 'auto',
        reason: 'service',
        createdAt: today(11),
        showId: 'other' as never,
      }),
    ];
    expect(latestServicePoint([older, newer, ...others], SHOW)).toBe(newer);
    expect(latestServicePoint(others.slice(0, 2), SHOW)).toBeNull();
  });
});

function setup(snapshots: Snapshot[]) {
  const program = new FakeProgram();
  program.shows = [
    {
      id: SHOW,
      name: 'Sunday',
      venueId: 'v1',
      settings: { tempoBpm: 120 },
      createdAt: '2026-03-01T10:00:00.000Z',
      updatedAt: '2026-03-01T10:00:00.000Z',
    },
  ];
  program.venues = [{ id: 'v1', name: 'Hall', createdAt: '2026-03-01T10:00:00.000Z' }];
  program.currentShowId = SHOW;
  program.snapshots = snapshots;
  return program;
}

const morning = () =>
  snapshot({
    name: 'Before service · Sun 9:02 AM',
    kind: 'auto',
    reason: 'service',
    createdAt: today(9, 2),
  });
const imported = () =>
  snapshot({
    name: 'Before Planning Center import',
    kind: 'auto',
    reason: 'import',
    createdAt: today(8, 30),
  });

describe('Restore points in the Shows panel', () => {
  it('shows the latest "before service" restore point first, with a friendly restore', async () => {
    const user = userEvent.setup();
    const point = morning();
    const program = setup([
      imported(),
      point,
      snapshot({ name: 'My snapshot', createdAt: today(7) }),
    ]);
    program.on('snapshot.restore', () => ({
      show: program.shows[0],
      snapshot: point,
      safetySnapshot: snapshot({
        name: 'Before restoring "Before service · Sun 9:02 AM"',
        kind: 'auto',
        reason: 'restore',
        createdAt: today(11),
      }),
    }));
    renderProgram(<showsPanel.component {...panelProps} />, { program });

    const card = await screen.findByTestId('restore-featured');
    expect(
      within(card).getByRole('heading', { name: 'Restore to before this morning' }),
    ).toBeVisible();
    expect(card).toHaveTextContent(
      'Beacon saved this show automatically just before the service started',
    );

    // The list names the automatic ones by why they were taken, and the manual one as given.
    const list = screen.getByTestId('snapshot-list');
    expect(within(list).getByText(/^Before service · /)).toBeInTheDocument();
    expect(within(list).getByText('Before Planning Center import')).toBeInTheDocument();
    expect(within(list).getByText('My snapshot')).toBeInTheDocument();

    // Nothing happens until it is confirmed, and the dialog says what is lost and how to undo it.
    await user.click(within(card).getByRole('button', { name: 'Restore to before this morning' }));
    const dialog = await screen.findByRole('dialog', {
      name: /^Restore the show to Before service/,
    });
    expect(program.callsOf('snapshot.restore')).toHaveLength(0);
    expect(dialog).toHaveTextContent('Everything changed in it since then is replaced');
    expect(dialog).toHaveTextContent('Beacon first saves the show as it is now');
    await user.click(within(dialog).getByRole('button', { name: 'Restore the show' }));
    await waitFor(() => expect(program.callsOf('snapshot.restore')).toHaveLength(1));
    expect(program.callsOf('snapshot.restore')[0]?.input).toEqual({ snapshotId: point.id });
    expect(await screen.findByText(/The version before is saved as/)).toBeInTheDocument();
  });

  it('restores any snapshot of the list the same way', async () => {
    const user = userEvent.setup();
    const manual = snapshot({ name: 'My snapshot', createdAt: today(7) });
    const program = setup([manual]);
    renderProgram(<showsPanel.component {...panelProps} />, { program });
    expect(screen.queryByTestId('restore-featured')).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Restore My snapshot' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore the show to My snapshot?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restore the show' }));
    await waitFor(() => expect(program.callsOf('snapshot.restore')).toHaveLength(1));
    expect(program.callsOf('snapshot.restore')[0]?.input).toEqual({ snapshotId: manual.id });
  });

  it('names an older restore point by its day instead of "this morning"', async () => {
    const program = setup([
      snapshot({ name: 'x', kind: 'auto', reason: 'service', createdAt: daysAgo(3, 9) }),
    ]);
    renderProgram(<showsPanel.component {...panelProps} />, { program });
    const card = await screen.findByTestId('restore-featured');
    expect(within(card).getByRole('heading').textContent).toMatch(/^Restore to before \S+ \d/);
    expect(within(card).getByRole('heading').textContent).not.toMatch(/this morning/);
  });

  it('keeps restoring an Admin job: a Programmer sees the restore point but no button', async () => {
    const program = setup([morning()]);
    renderProgram(<showsPanel.component {...panelProps} />, { program, role: 'programmer' });
    const card = await screen.findByTestId('restore-featured');
    expect(within(card).queryByRole('button')).toBeNull();
    expect(card).toHaveTextContent('Only an Admin can restore a restore point.');
    expect(screen.queryByRole('button', { name: /^Restore/ })).toBeNull();
  });
});

describe('Auto-saves in the snapshot list', () => {
  const autoSave = (hour: number) =>
    snapshot({
      name: 'Auto-save · Thu 10:29 PM',
      kind: 'auto',
      reason: 'auto',
      createdAt: today(hour),
    });

  it('labels them in the viewer time zone, tags them "Auto" and can hide them', async () => {
    const user = userEvent.setup();
    const program = setup([
      autoSave(10),
      autoSave(9),
      snapshot({ name: 'Mine', createdAt: today(7) }),
    ]);
    renderProgram(<showsPanel.component {...panelProps} />, { program });
    const list = await screen.findByTestId('snapshot-list');
    expect(within(list).getAllByText(/^Auto-save · /)).toHaveLength(2);
    expect(within(list).getAllByText('Auto')).toHaveLength(2);
    // Not the "before service" restore point: no featured card.
    expect(screen.queryByTestId('restore-featured')).toBeNull();

    await user.click(screen.getByLabelText('Show Auto-saves (2)'));
    expect(within(screen.getByTestId('snapshot-list')).queryByText(/^Auto-save · /)).toBeNull();
    expect(within(screen.getByTestId('snapshot-list')).getByText('Mine')).toBeInTheDocument();
  });

  it('starts with a long run of Auto-saves hidden', async () => {
    const program = setup([
      ...Array.from({ length: 11 }, (_, i) => autoSave(i)),
      snapshot({ name: 'Mine', createdAt: today(7) }),
    ]);
    renderProgram(<showsPanel.component {...panelProps} />, { program });
    const toggle = await screen.findByLabelText('Show Auto-saves (11)');
    expect(toggle).not.toBeChecked();
    expect(within(screen.getByTestId('snapshot-list')).queryByText(/^Auto-save · /)).toBeNull();
  });
});
