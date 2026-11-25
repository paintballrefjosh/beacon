import { act, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useActiveCue, mergePlayback } from '../src/api/playback.js';
import { cuelistTabsPanel as cuelistsPanel } from '../src/panels/cuelist-tabs.js';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';
import type { CuelistWithCues } from '@beacon/core';

const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  const worship = makeCuelist(1, 'Worship Set', (id) => [
    makeCue(id, '1', { name: 'Intro' }),
    makeCue(id, '2', { name: 'Song' }),
    makeCue(id, '3', { name: 'Outro' }),
  ]);
  program.cuelists = [worship];
  return { program, worship };
}

/** A `playback` WS event for the cuelist, as the server sends it. */
function event(
  list: CuelistWithCues,
  cueIndex: number | null,
  extra: Record<string, unknown> = {},
) {
  const cue = cueIndex === null ? undefined : list.cues[cueIndex];
  const next = list.cues[(cueIndex ?? -1) + 1];
  return {
    cuelistId: list.id,
    activeCue: cue?.number ?? null,
    progress: 1,
    activeCueId: cue?.id ?? null,
    activeCueName: cue?.name ?? null,
    nextCue: next?.number ?? null,
    master: 1,
    releasing: false,
    pendingTriggerSec: null,
    programVersion: 1,
    ...extra,
  };
}

function Probe({ id }: { id: string }) {
  const active = useActiveCue(id);
  return (
    <output aria-label="active">
      {active
        ? `${active.cueNumber}|${active.cueName}|${Math.round(active.progress * 100)}|next=${active.nextCueNumber}`
        : 'none'}
    </output>
  );
}

const probe = () => screen.getByLabelText('active').textContent;

beforeEach(() => cueFocus.clear());

describe('useActiveCue', () => {
  it('is null until a cue runs, then follows playback events', async () => {
    const { program, worship } = setup();
    const { socket } = renderProgram(<Probe id={worship.id} />, { program });
    await waitFor(() => expect(socket.handlers.get('playback')?.size).toBe(1));
    await waitFor(() => expect(probe()).toBe('none'));

    act(() => socket.emit('playback', event(worship, 0, { progress: 0.25 })));
    await waitFor(() => expect(probe()).toBe('1|Intro|25|next=2'));

    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(() => expect(probe()).toBe('2|Song|100|next=3'));

    act(() => socket.emit('playback', event(worship, null)));
    await waitFor(() => expect(probe()).toBe('none'));
  });

  it('starts from GET /playback and ignores other cuelists', async () => {
    const { program, worship } = setup();
    program.playback = {
      programVersion: 1,
      grandMaster: 0.5,
      blackout: false,
      tempo: { bpm: 120, beatPhase: 0 },
      cuelists: [
        {
          cuelistId: worship.id,
          number: 1,
          name: worship.name,
          activeCueId: worship.cues[1]?.id ?? null,
          activeCueNumber: '2',
          activeCueName: 'Song',
          nextCueId: worship.cues[2]?.id ?? null,
          nextCueNumber: '3',
          progress: 0.5,
          pendingTriggerSec: 2,
          master: 1,
          releasing: false,
          paused: false,
          leavingCueId: null,
          leavingFrom: 1,
        },
      ],
    };
    const { socket } = renderProgram(<Probe id={worship.id} />, { program });
    await waitFor(() => expect(probe()).toBe('2|Song|50|next=3'));
    act(() => socket.emit('playback', { ...event(worship, 0), cuelistId: 'some-other-list' }));
    expect(probe()).toBe('2|Song|50|next=3');
  });

  it('unsubscribes from the topic when the last consumer unmounts', async () => {
    const { program, worship } = setup();
    const { socket, unmount } = renderProgram(<Probe id={worship.id} />, { program });
    await waitFor(() => expect(socket.handlers.get('playback')?.size).toBe(1));
    unmount();
    expect(socket.handlers.get('playback')?.size ?? 0).toBe(0);
  });
});

describe('mergePlayback', () => {
  const snapshot = {
    programVersion: 1,
    grandMaster: 0.8,
    blackout: true,
    cuelists: [
      {
        cuelistId: 'l1',
        number: 1,
        name: 'L',
        activeCueId: 'c1',
        activeCueNumber: '1',
        activeCueName: 'A',
        nextCueId: 'c2',
        nextCueNumber: '2',
        progress: 1,
        pendingTriggerSec: null,
        master: 0.7,
        releasing: false,
      },
    ],
  } as never;
  const ev = (over: Record<string, unknown>) => ({
    event: {
      cuelistId: 'l1',
      activeCue: '2',
      progress: 0.5,
      activeCueId: 'c2',
      activeCueName: 'B',
      nextCue: '2',
      ...over,
    },
    at: 2000,
  });

  it('lets newer events win and older ones lose against a fresh snapshot', () => {
    const newer = mergePlayback(snapshot, 1000, { l1: ev({}) } as never);
    expect(newer.cuelists.get('l1')?.activeCueNumber).toBe('2');
    expect(newer.grandMaster).toBe(0.8);
    expect(newer.blackout).toBe(true);
    // The snapshot (re-read at 3000) is newer than the event (2000).
    const older = mergePlayback(snapshot, 3000, { l1: ev({}) } as never);
    expect(older.cuelists.get('l1')?.activeCueNumber).toBe('1');
  });

  it('keeps the next cue id while the event names the same next cue', () => {
    const same = mergePlayback(snapshot, 1000, { l1: ev({ nextCue: '2' }) } as never);
    expect(same.cuelists.get('l1')?.nextCueId).toBe('c2');
    const other = mergePlayback(snapshot, 1000, { l1: ev({ nextCue: '9' }) } as never);
    expect(other.cuelists.get('l1')?.nextCueId).toBeNull();
  });
});

describe('panels follow live playback', () => {
  it('Cue Sheet marks the live and next cue and shows the fade progress', async () => {
    const { program, worship } = setup();
    const CueSheet = cueSheetPanel.component;
    cueFocus.focusCuelist(worship.id);
    const { socket } = renderProgram(<CueSheet {...panelProps} />, { program });
    const row = async (n: string) =>
      (await screen.findAllByRole('row')).find((r) => r.getAttribute('data-number') === n);
    await row('1');
    act(() => socket.emit('playback', event(worship, 1, { progress: 0.4 })));
    await waitFor(async () => expect((await row('2'))?.getAttribute('data-live')).toBe('true'));
    expect((await row('2'))?.getAttribute('aria-current')).toBe('true');
    expect((await row('2'))?.getAttribute('data-fading')).toBe('true');
    expect((await row('3'))?.getAttribute('data-next')).toBe('true');
    expect((await row('1'))?.getAttribute('data-live')).toBeNull();
    // The transition finished.
    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(async () => expect((await row('2'))?.getAttribute('data-fading')).toBeNull());
  });

  it('a cuelist tab shows a green dot and the fade progress while the cuelist runs', async () => {
    const { program, worship } = setup();
    const Cuelists = cuelistsPanel.component;
    const { socket } = renderProgram(<Cuelists {...panelProps} />, { program });
    const tab = async () => (await screen.findByRole('tab', { name: /Worship/ })).parentElement;
    await waitFor(async () => expect(await tab()).not.toBeNull());
    expect((await tab())?.getAttribute('data-running')).toBeNull();
    act(() => socket.emit('playback', event(worship, 0, { progress: 0.3 })));
    await waitFor(async () => expect((await tab())?.getAttribute('data-running')).toBe('true'));
    const li = (await tab()) as HTMLElement;
    expect(within(li).getByTestId('tab-running')).toBeInTheDocument();
    expect(within(li).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
    act(() => socket.emit('playback', event(worship, null)));
    await waitFor(async () => expect((await tab())?.getAttribute('data-running')).toBeNull());
  });
});
