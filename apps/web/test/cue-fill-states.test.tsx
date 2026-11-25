import type { CuelistWithCues } from '@beacon/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { cuelistTabsPanel as cueSheetPanel } from '../src/panels/cuelist-tabs.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

/**
 * What every cue's background shows while a cuelist plays (SPEC §10.2): cues before the running
 * one are solid green, the running one fills during its fade, a Back recedes the cue it leaves,
 * a release drains from where the fade-in had got to (it never jumps to full), and Pause marks
 * the cuelist and holds the fill.
 */

const CueSheetPanel = cueSheetPanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  const worship = makeCuelist(1, 'Worship Set', (id) => [
    makeCue(id, '1', { name: 'Intro', timing: { fadeSec: 3 } }),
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
    paused: false,
    pendingTriggerSec: null,
    programVersion: 1,
    ...extra,
  };
}

const row = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="row"][data-number="${number}"]`);
  if (!found) throw new Error(`no row for cue ${number}`);
  return found;
};
const card = (number: string) => {
  const found = document.querySelector<HTMLElement>(`[role="option"][data-number="${number}"]`);
  if (!found) throw new Error(`no card for cue ${number}`);
  return found;
};
const fillOf = (element: HTMLElement) => within(element).queryByTestId('cue-fill');
const amountOf = (element: HTMLElement) => fillOf(element)?.getAttribute('data-amount') ?? null;
const kindOf = (element: HTMLElement) => fillOf(element)?.getAttribute('data-kind') ?? null;

beforeEach(() => {
  cueFocus.clear();
  window.localStorage.clear();
});

describe.each([
  ['table', row, async () => screen.findByRole('grid', { name: 'Cues' })],
  [
    'strip',
    card,
    async () => {
      window.localStorage.setItem('beacon.cueSheet.layout', 'horizontal');
      return screen.findByRole('listbox', { name: 'Cues, left to right' });
    },
  ],
] as const)('cue backgrounds in the %s', (_name, cueOf, ready) => {
  async function open() {
    const { program, worship } = setup();
    // The layout is read when the panel mounts: choose it before rendering.
    if (_name === 'strip') window.localStorage.setItem('beacon.cueSheet.layout', 'horizontal');
    const { socket } = renderProgram(<CueSheetPanel {...panelProps} />, { program });
    await ready();
    return { socket, worship, program };
  }

  it('every cue before the running one is solid green', async () => {
    const { socket, worship } = await open();
    act(() => socket.emit('playback', event(worship, 2)));
    await waitFor(() => expect(cueOf('3')).toHaveAttribute('data-live', 'true'));
    for (const number of ['1', '2']) {
      expect(cueOf(number)).toHaveAttribute('data-done', 'true');
      expect(cueOf(number)).not.toHaveAttribute('data-live');
      expect(kindOf(cueOf(number))).toBe('done');
      expect(amountOf(cueOf(number))).toBe('1.000');
    }
    expect(kindOf(cueOf('3'))).toBe('in');
    expect(amountOf(cueOf('3'))).toBe('1.000');
    // Going back to cue 2 un-greens cue 3 (it is after the running cue).
    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(() => expect(cueOf('2')).toHaveAttribute('data-live', 'true'));
    expect(cueOf('1')).toHaveAttribute('data-done', 'true');
    expect(fillOf(cueOf('3'))).toBeNull();
    expect(cueOf('3')).not.toHaveAttribute('data-done');
  });

  it('the running cue fills during its fade while the earlier ones are already green', async () => {
    const { socket, worship } = await open();
    act(() => socket.emit('playback', event(worship, 1, { progress: 0.4 })));
    await waitFor(() => expect(amountOf(cueOf('2'))).toBe('0.400'));
    expect(kindOf(cueOf('2'))).toBe('in');
    expect(cueOf('2')).toHaveAttribute('data-fading', 'true');
    expect(amountOf(cueOf('1'))).toBe('1.000');
    expect(fillOf(cueOf('3'))).toBeNull();
  });

  it('a release in the middle of a fade-in drains from where it had got to, never from full', async () => {
    const { socket, worship } = await open();
    const outro = worship.cues[1]?.id;
    act(() => socket.emit('playback', event(worship, 1, { progress: 0.4 })));
    await waitFor(() => expect(amountOf(cueOf('2'))).toBe('0.400'));
    const amounts: number[] = [];
    for (const progress of [0, 0.1, 0.5, 0.9]) {
      act(() =>
        socket.emit(
          'playback',
          event(worship, null, {
            releasing: true,
            progress,
            leavingCueId: outro,
            leavingFrom: 0.4,
          }),
        ),
      );
      await waitFor(() => expect(kindOf(cueOf('2'))).toBe('out'));
      await waitFor(() =>
        expect(Number(amountOf(cueOf('2')))).toBeCloseTo(0.4 * (1 - progress), 3),
      );
      amounts.push(Number(amountOf(cueOf('2'))));
    }
    // Never more than the fill had when the release was pressed: no jump to 100 %.
    expect(Math.max(...amounts)).toBeLessThanOrEqual(0.4 + 1e-9);
    expect(amounts).toEqual([...amounts].sort((a, b) => b - a));
    // The cue before it recedes with it (from full), in plain green.
    expect(kindOf(cueOf('1'))).toBe('back');
  });

  it('Back recedes the fill of the cue it leaves and shows the cue it lands on as reached', async () => {
    const { socket, worship } = await open();
    act(() => socket.emit('playback', event(worship, 2)));
    await waitFor(() => expect(cueOf('3')).toHaveAttribute('data-live', 'true'));
    const left = worship.cues[2]?.id;
    act(() =>
      socket.emit(
        'playback',
        event(worship, 1, { progress: 0.25, leavingCueId: left, leavingFrom: 1 }),
      ),
    );
    await waitFor(() => expect(cueOf('2')).toHaveAttribute('data-live', 'true'));
    // The cue landed on is solid, not a forward-progressing fill.
    expect(kindOf(cueOf('2'))).toBe('done');
    expect(amountOf(cueOf('2'))).toBe('1.000');
    expect(cueOf('2')).not.toHaveAttribute('data-fading');
    expect(amountOf(cueOf('1'))).toBe('1.000');
    // The cue it left recedes, in green, from where it was.
    expect(kindOf(cueOf('3'))).toBe('back');
    expect(amountOf(cueOf('3'))).toBe('0.750');
    expect(cueOf('3')).toHaveAttribute('data-receding', 'true');
    act(() =>
      socket.emit(
        'playback',
        event(worship, 1, { progress: 0.8, leavingCueId: left, leavingFrom: 1 }),
      ),
    );
    await waitFor(() => expect(amountOf(cueOf('3'))).toBe('0.200'));
    // Done: no fill left on the cue it left.
    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(() => expect(fillOf(cueOf('3'))).toBeNull());
  });

  it('a paused cuelist is marked, holds its fill and its button reads Resume', async () => {
    const user = userEvent.setup();
    const { socket, worship, program } = await open();
    act(() => socket.emit('playback', event(worship, 1, { progress: 0.4 })));
    await waitFor(() => expect(amountOf(cueOf('2'))).toBe('0.400'));
    expect(screen.getByRole('button', { name: 'Pause Worship Set' })).toBeEnabled();
    expect(cueOf('2')).not.toHaveAttribute('data-paused');

    act(() => socket.emit('playback', event(worship, 1, { progress: 0.4, paused: true })));
    await waitFor(() => expect(cueOf('2')).toHaveAttribute('data-paused', 'true'));
    expect(fillOf(cueOf('2'))).toHaveAttribute('data-paused', 'true');
    expect(amountOf(cueOf('2'))).toBe('0.400');
    expect(within(cueOf('2')).getByText('Paused')).toBeInTheDocument();
    expect(screen.getByTestId('tab-paused')).toBeInTheDocument();
    const resume = screen.getByRole('button', { name: 'Resume Worship Set' });
    expect(resume).toHaveAttribute('aria-pressed', 'true');

    await user.click(resume);
    await waitFor(() => expect(program.callsOf('cuelist.pause')).toHaveLength(1));
    expect(program.callsOf('cuelist.pause')[0]?.input).toEqual({ cuelistId: worship.id });

    act(() => socket.emit('playback', event(worship, 1, { progress: 0.6 })));
    await waitFor(() => expect(amountOf(cueOf('2'))).toBe('0.600'));
    expect(cueOf('2')).not.toHaveAttribute('data-paused');
    expect(screen.queryByTestId('tab-paused')).not.toBeInTheDocument();
  });

  it('Pause is off while nothing is playing', async () => {
    await open();
    expect(await screen.findByRole('button', { name: 'Pause Worship Set' })).toBeDisabled();
  });
});
