import { act, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LiveSync } from '../src/api/live-sync.js';
import { mergePlayback, readBlackout, usePlaybackLive } from '../src/api/playback.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

describe('mergePlayback with masters', () => {
  const snapshot = {
    programVersion: 1,
    grandMaster: 1,
    blackout: false,
    tempo: { bpm: 120, beatPhase: 0 },
    cuelists: [],
  };

  it('prefers a masters event that is newer than the snapshot', () => {
    const merged = mergePlayback(snapshot, 100, undefined, {
      event: { grandMaster: 0.4, blackout: true },
      at: 200,
    });
    expect(merged.grandMaster).toBe(0.4);
    expect(merged.blackout).toBe(true);
  });

  it('ignores a masters event the snapshot already covers', () => {
    const merged = mergePlayback(snapshot, 300, undefined, {
      event: { grandMaster: 0.4, blackout: true },
      at: 200,
    });
    expect(merged.grandMaster).toBe(1);
    expect(merged.blackout).toBe(false);
  });
});

function Probe() {
  const live = usePlaybackLive();
  return (
    <output aria-label="masters">
      {live.grandMaster === null ? '?' : Math.round(live.grandMaster * 100)}|{String(live.blackout)}
    </output>
  );
}

const sleep = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe('Grand Master and blackout from the masters event', () => {
  it('reads the snapshot first and never polls GET /playback', async () => {
    const program = new FakeProgram();
    program.cuelists = [makeCuelist(1, 'A', (id) => [makeCue(id, '1')])];
    const view = renderProgram(<Probe />, { program });
    await waitFor(() => expect(screen.getByLabelText('masters')).toHaveTextContent('100|false'));
    const fetched = program.playbackPolls;
    await sleep(300);
    expect(program.playbackPolls).toBe(fetched);
    expect(view.socket.handlers.has('masters')).toBe(true);
  });

  it('subscribes to the virtual masters topic and follows pushed events', async () => {
    const program = new FakeProgram();
    program.cuelists = [makeCuelist(1, 'A', (id) => [makeCue(id, '1')])];
    const view = renderProgram(<Probe />, { program });
    await waitFor(() => expect(view.socket.handlers.get('masters')?.size).toBe(1));
    await sleep(60);
    act(() => view.socket.emit('masters', { type: 'masters', grandMaster: 0.3, blackout: true }));
    await waitFor(() => expect(screen.getByLabelText('masters')).toHaveTextContent('30|true'));
    expect(readBlackout(view.queryClient)).toBe(true);
    // A later push still updates the screen.
    act(() => view.socket.emit('masters', { type: 'masters', grandMaster: 1, blackout: false }));
    await waitFor(() => expect(screen.getByLabelText('masters')).toHaveTextContent('100|false'));
  });

  it('does not treat masters as a cuelist event', async () => {
    const program = new FakeProgram();
    program.cuelists = [makeCuelist(1, 'A', (id) => [makeCue(id, '1')])];
    const view = renderProgram(<Probe />, { program });
    await waitFor(() => expect(view.socket.handlers.get('playback')?.size).toBe(1));
    expect(view.socket.handlers.get('playback')?.size).toBe(1);
    act(() => view.socket.emit('masters', { type: 'masters', grandMaster: 0.5, blackout: false }));
    await waitFor(() => expect(screen.getByLabelText('masters')).toHaveTextContent('50|false'));
  });

  it('refetches the snapshot after the socket reconnects (resync)', async () => {
    const program = new FakeProgram();
    program.cuelists = [makeCuelist(1, 'A', (id) => [makeCue(id, '1')])];
    const view = renderProgram(
      <>
        <LiveSync />
        <Probe />
      </>,
      { program },
    );
    await waitFor(() => expect(program.playbackPolls).toBeGreaterThanOrEqual(1));
    const before = program.playbackPolls;
    act(() => view.socket.setState('reconnecting'));
    act(() => view.socket.setState('open'));
    await waitFor(() => expect(program.playbackPolls).toBeGreaterThan(before));
  });
});
