import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { liveKeys } from '../src/api/live-feed.js';
import { TempoClock } from '../src/api/tempo.js';
import { ManualFrameClock } from '../src/lib/frame-clock.js';
import { playbackPanel } from '../src/panels/playback.js';
import type { PanelProps } from '../src/panels/panel-definition.js';
import { servicePanel } from '../src/panels/service.js';
import { BeatIndicator, TempoControls } from '../src/panels/tempo-controls.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

const panelProps = {} as PanelProps;

function setup(tempo: { bpm: number; beatPhase: number } | null = { bpm: 120, beatPhase: 0 }) {
  const program = new FakeProgram();
  program.cuelists = [makeCuelist(1, 'Worship', (id) => [makeCue(id, '1', { name: 'One' })])];
  program.tempo = tempo;
  return program;
}

function renderIndicator(clock: TempoClock, frame: ManualFrameClock) {
  return render(<BeatIndicator clock={clock} frame={frame} />);
}

describe('BeatIndicator', () => {
  it('flashes on every beat and not in between, on animation frames', () => {
    const clock = new TempoClock();
    clock.update({ bpm: 120, beatPhase: 0, at: 0 });
    const frames = new ManualFrameClock();
    const { getByTestId } = renderIndicator(clock, frames);
    const dot = getByTestId('beat-indicator');
    // 120 BPM: a beat every 500 ms, lit for the first 18% of it.
    expect(dot).toHaveAttribute('data-on', 'true');
    frames.tick(250);
    expect(dot).toHaveAttribute('data-on', 'false');
    expect(dot.dataset['beatLevel']).toBe('0.00');
    frames.tick(250);
    expect(dot).toHaveAttribute('data-on', 'true');
    frames.tick(40);
    expect(Number(dot.dataset['beatLevel'])).toBeGreaterThan(0.5);
    expect(Number(dot.dataset['beatLevel'])).toBeLessThan(1);
  });

  it('stays dark until the tempo is known and stops its frames on unmount', () => {
    const clock = new TempoClock();
    const frames = new ManualFrameClock();
    const view = renderIndicator(clock, frames);
    frames.tick(16);
    expect(view.getByTestId('beat-indicator')).toHaveAttribute('data-on', 'false');
    expect(frames.pending).toBe(1);
    view.unmount();
    expect(frames.pending).toBe(0);
  });
});

describe('TempoControls', () => {
  it('shows the BPM the server reports', async () => {
    renderProgram(<TempoControls variant="bar" />, {
      program: setup({ bpm: 128, beatPhase: 0.2 }),
    });
    expect(await screen.findByLabelText('Tempo 128 BPM')).toHaveTextContent('128');
    expect(screen.getByTestId('beat-indicator')).toBeInTheDocument();
  });

  it('shows a dash while no tempo is known', async () => {
    const { queryClient } = renderProgram(<TempoControls variant="bar" />, {
      program: setup(null),
    });
    // Also once the server has answered, not only before.
    await waitFor(() => expect(queryClient.getQueryData(liveKeys.playbackSnapshot)).toBeDefined());
    expect(await screen.findByTestId('tempo-bpm')).toHaveTextContent('—');
  });

  it('TAP sends tempo.tap and re-reads the tempo', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('tempo.tap', () => ({ bpm: 128 }));
    renderProgram(<TempoControls variant="card" />, { program });
    await screen.findByLabelText('Tempo 120 BPM');
    const polls = program.playbackPolls;
    program.tempo = { bpm: 128, beatPhase: 0.1 };
    await user.click(screen.getByRole('button', { name: 'TAP' }));
    await waitFor(() => expect(program.callsOf('tempo.tap')).toHaveLength(1));
    expect(program.callsOf('tempo.tap')[0]?.input).toEqual({});
    await waitFor(() => expect(program.playbackPolls).toBeGreaterThan(polls));
    expect(await screen.findByLabelText('Tempo 128 BPM')).toBeInTheDocument();
  });

  it('sets the BPM from the entry field', async () => {
    const user = userEvent.setup();
    const program = setup();
    program.on('tempo.set', (input) => ({ bpm: (input as { bpm: number }).bpm }));
    renderProgram(<TempoControls variant="bar" />, { program });
    await screen.findByLabelText('Tempo 120 BPM');
    const entry = screen.getByLabelText('Tempo in BPM');
    await user.type(entry, '96,5');
    await user.click(screen.getByRole('button', { name: 'Set' }));
    await waitFor(() => expect(program.callsOf('tempo.set')).toHaveLength(1));
    expect(program.callsOf('tempo.set')[0]?.input).toEqual({ bpm: 96.5 });
    // The field is emptied and the readout shows the new tempo straight away.
    expect(entry).toHaveValue('');
    expect(screen.getByTestId('tempo-bpm')).toHaveTextContent('96.5');
  });

  it('refuses a tempo out of range without calling the server', async () => {
    const user = userEvent.setup();
    const program = setup();
    renderProgram(<TempoControls variant="bar" />, { program });
    await screen.findByLabelText('Tempo 120 BPM');
    await user.type(screen.getByLabelText('Tempo in BPM'), '999');
    await user.click(screen.getByRole('button', { name: 'Set' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a tempo from 20 to 300 BPM.');
    expect(program.callsOf('tempo.set')).toHaveLength(0);
  });

  it('is read-only for someone who cannot run playback', async () => {
    const program = setup();
    renderProgram(<TempoControls variant="bar" />, { program, without: ['playback.run'] });
    await screen.findByLabelText('Tempo 120 BPM');
    expect(screen.getByRole('button', { name: 'TAP' })).toBeDisabled();
    expect(screen.getByLabelText('Tempo in BPM')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Set' })).toBeDisabled();
  });

  it('follows a tempo change pushed on the playback topic', async () => {
    const program = setup();
    const { socket } = renderProgram(<TempoControls variant="bar" />, { program });
    await screen.findByLabelText('Tempo 120 BPM');
    act(() =>
      socket.emit('playback', {
        cuelistId: program.cuelists[0]?.id,
        activeCue: null,
        progress: 1,
        activeCueId: null,
        activeCueName: null,
        nextCue: '1',
        master: 1,
        releasing: false,
        pendingTriggerSec: null,
        programVersion: 1,
        tempo: { bpm: 140, beatPhase: 0.5 },
      }),
    );
    expect(await screen.findByLabelText('Tempo 140 BPM')).toBeInTheDocument();
  });
});

describe('tempo in the panels', () => {
  it('the Playback panel has the tempo controls', async () => {
    const Panel = playbackPanel.component;
    renderProgram(<Panel {...panelProps} />, { program: setup() });
    expect(await screen.findByLabelText('Tempo 120 BPM')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'TAP' })).toBeEnabled();
  });

  it('the Service panel has the tempo controls', async () => {
    const Panel = servicePanel.component;
    renderProgram(<Panel {...panelProps} />, { program: setup() });
    expect(await screen.findByLabelText('Tempo 120 BPM')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'TAP' })).toBeEnabled();
  });
});
