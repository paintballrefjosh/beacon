import type { CuelistWithCues } from '@beacon/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { playbackPanel } from '../src/panels/playback.js';
import { cueFocus } from '../src/state/cue-focus.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const PlaybackPanel = playbackPanel.component;
const panelProps = {} as PanelProps;

function setup() {
  const program = new FakeProgram();
  const worship = makeCuelist(
    1,
    'Worship Set',
    (id) => [makeCue(id, '1', { name: 'Intro' }), makeCue(id, '2', { name: 'Song' })],
    { masterLevel: 0.8 },
  );
  const offering = makeCuelist(2, 'Offering', (id) => [makeCue(id, '1', { name: 'Plates' })]);
  program.cuelists = [worship, offering];
  return { program, worship, offering };
}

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
    master: list.masterLevel,
    releasing: false,
    pendingTriggerSec: null,
    programVersion: 1,
    ...extra,
  };
}

const strip = async (number: number) =>
  (await screen.findByRole('list', { name: 'Cuelist faders' })).querySelector(
    `[data-cuelist="${number}"]`,
  ) as HTMLElement;

beforeEach(() => cueFocus.clear());

describe('Playback panel', () => {
  it('shows the Grand Master, blackout and a strip per cuelist with its master', async () => {
    const { program } = setup();
    program.playback = { ...program['idlePlayback'](), grandMaster: 0.5 };
    renderProgram(<PlaybackPanel {...panelProps} />, { program });
    const worship = await strip(1);
    expect(within(worship).getByText('Worship Set')).toBeInTheDocument();
    expect(within(worship).getByRole('slider', { name: 'Master of Worship Set' })).toHaveAttribute(
      'aria-valuenow',
      '80',
    );
    await waitFor(() =>
      expect(screen.getByRole('slider', { name: 'Grand Master' })).toHaveAttribute(
        'aria-valuenow',
        '50',
      ),
    );
    expect(screen.getByRole('button', { name: 'Blackout' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(within(await strip(2)).getByText('Offering')).toBeInTheDocument();
  });

  it('sends the Grand Master and cuelist masters while the faders move', async () => {
    const user = userEvent.setup();
    const { program, worship } = setup();
    renderProgram(<PlaybackPanel {...panelProps} />, { program });
    const gm = await screen.findByRole('slider', { name: 'Grand Master' });
    gm.focus();
    await user.keyboard('{PageDown}');
    await waitFor(() => expect(program.callsOf('master.grand.set')).toHaveLength(1));
    expect(program.callsOf('master.grand.set')[0]?.input).toEqual({ level: 0.9 });
    // Optimistic: the readout moved before the server confirmed.
    expect(gm).toHaveAttribute('aria-valuenow', '90');
    const master = within(await strip(1)).getByRole('slider', { name: 'Master of Worship Set' });
    master.focus();
    await user.keyboard('{Home}');
    await waitFor(() => expect(program.callsOf('cuelist.setMaster')).toHaveLength(1));
    expect(program.callsOf('cuelist.setMaster')[0]?.input).toEqual({
      cuelistId: worship.id,
      level: 0,
    });
  });

  it('toggles blackout with a clear visual state', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    renderProgram(<PlaybackPanel {...panelProps} />, { program });
    const button = await screen.findByRole('button', { name: 'Blackout' });
    expect(screen.queryByText(/all output is forced to zero/)).toBeNull();
    await user.click(button);
    await waitFor(() => expect(program.callsOf('master.blackout.toggle')).toHaveLength(1));
    expect(program.callsOf('master.blackout.toggle')[0]?.input).toEqual({ on: true });
    const on = screen.getByRole('button', { name: 'BLACKOUT ON' });
    expect(on).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/BLACKOUT: all output/)).toBeInTheDocument();
    await user.click(on);
    await waitFor(() => expect(program.callsOf('master.blackout.toggle')).toHaveLength(2));
    expect(program.callsOf('master.blackout.toggle')[1]?.input).toEqual({ on: false });
  });

  it('shows a blackout that is already on', async () => {
    const { program } = setup();
    program.playback = { ...program['idlePlayback'](), blackout: true };
    renderProgram(<PlaybackPanel {...panelProps} />, { program });
    expect(await screen.findByRole('button', { name: 'BLACKOUT ON' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('runs GO, Back and Release per cuelist and focuses it', async () => {
    const user = userEvent.setup();
    const { program, worship, offering } = setup();
    renderProgram(<PlaybackPanel {...panelProps} />, { program });
    await screen.findByRole('button', { name: 'GO Offering' });
    await user.click(screen.getByRole('button', { name: 'GO Offering' }));
    await user.click(screen.getByRole('button', { name: 'Back Worship Set' }));
    await user.click(screen.getByRole('button', { name: 'Release Worship Set' }));
    await waitFor(() => expect(program.calls).toHaveLength(3));
    expect(program.calls).toEqual([
      { name: 'cuelist.go', input: { cuelistId: offering.id } },
      { name: 'cuelist.back', input: { cuelistId: worship.id } },
      { name: 'cuelist.release', input: { cuelistId: worship.id } },
    ]);
    expect(cueFocus.get().cuelistId).toBe(worship.id);
  });

  it('shows the current and next cue, the fade progress and the follow countdown', async () => {
    const { program, worship } = setup();
    const { socket } = renderProgram(<PlaybackPanel {...panelProps} />, { program });
    const row = await strip(1);
    await waitFor(() => expect(within(row).getByText('Not running')).toBeInTheDocument());
    expect(within(row).getByText('Intro')).toBeInTheDocument(); // the next cue is cue 1
    act(() =>
      socket.emit('playback', event(worship, 0, { progress: 0.4, pendingTriggerSec: 2.5 })),
    );
    await waitFor(() => expect(row).toHaveAttribute('data-running', 'true'));
    const current = row.querySelector('[data-role="current"]') as HTMLElement;
    expect(current).toHaveTextContent('1');
    expect(current).toHaveTextContent('Intro');
    const next = row.querySelector('[data-role="next"]') as HTMLElement;
    expect(next).toHaveTextContent('2');
    expect(next).toHaveTextContent('Song');
    const bar = within(row).getByRole('progressbar', { name: 'Fade progress of Worship Set' });
    expect(bar).toHaveAttribute('aria-valuenow', '40');
    expect(bar).toHaveAttribute('data-fading', 'true');
    expect(within(row).getByText('Follow in 2.5 s')).toBeInTheDocument();

    act(() => socket.emit('playback', event(worship, 1)));
    await waitFor(() => expect(current).toHaveTextContent('Song'));
    expect(within(row).queryByText(/Follow in/)).toBeNull();
    expect(bar).toHaveAttribute('aria-valuenow', '100');
  });

  it('asks before releasing everything', async () => {
    const user = userEvent.setup();
    const { program } = setup();
    program.on('cuelist.releaseAll', () => ({ released: 2 }));
    renderProgram(<PlaybackPanel {...panelProps} />, { program });
    await user.click(await screen.findByRole('button', { name: /Release all/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Release all cuelists?');
    expect(program.callsOf('cuelist.releaseAll')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(program.callsOf('cuelist.releaseAll')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: /Release all/ }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Release all' }),
    );
    await waitFor(() => expect(program.callsOf('cuelist.releaseAll')).toHaveLength(1));
  });

  it('works for Operators', async () => {
    const user = userEvent.setup();
    const { program, offering } = setup();
    renderProgram(<PlaybackPanel {...panelProps} />, { program, role: 'operator' });
    await user.click(await screen.findByRole('button', { name: 'GO Offering' }));
    await waitFor(() => expect(program.callsOf('cuelist.go')).toHaveLength(1));
    expect(program.callsOf('cuelist.go')[0]?.input).toEqual({ cuelistId: offering.id });
  });

  it('says so when there are no cuelists', async () => {
    renderProgram(<PlaybackPanel {...panelProps} />, { program: new FakeProgram() });
    expect(await screen.findByText(/No cuelists yet/)).toBeInTheDocument();
  });
});
