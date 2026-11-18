import { act, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { parseMastersEvent } from '../src/api/live-feed.js';
import { mergePlayback, readBlackout, usePlaybackLive } from '../src/api/playback.js';
import { FakeProgram, makeCue, makeCuelist, renderProgram } from './program-helpers.js';

describe('parseMastersEvent', () => {
  it('recognises a masters payload and ignores cuelist events', () => {
    expect(parseMastersEvent({ grandMaster: 0.5, blackout: true })).toEqual({
      grandMaster: 0.5,
      blackout: true,
    });
    expect(parseMastersEvent({ type: 'masters', grandMaster: 2, blackout: false })).toEqual({
      grandMaster: 1,
      blackout: false,
    });
    expect(parseMastersEvent({ masters: { grandMaster: 0.25, blackout: false } })).toEqual({
      grandMaster: 0.25,
      blackout: false,
    });
    expect(parseMastersEvent({ cuelistId: 'c', activeCue: '1', progress: 1 })).toBeNull();
    expect(parseMastersEvent({ grandMaster: 'x', blackout: true })).toBeNull();
    expect(parseMastersEvent(null)).toBeNull();
  });
});

describe('mergePlayback with masters', () => {
  const snapshot = { programVersion: 1, grandMaster: 1, blackout: false, cuelists: [] };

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
  const live = usePlaybackLive({ pollMs: 40 });
  return (
    <output aria-label="masters">
      {live.grandMaster === null ? '?' : Math.round(live.grandMaster * 100)}|{String(live.blackout)}
    </output>
  );
}

function countedProgram() {
  const program = new FakeProgram();
  program.cuelists = [makeCuelist(1, 'A', (id) => [makeCue(id, '1')])];
  return { program, polls: () => program.playbackPolls };
}

const sleep = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe('Grand Master and blackout from the masters event', () => {
  it('polls GET /playback as a fallback while no masters event has arrived', async () => {
    const { program, polls } = countedProgram();
    renderProgram(<Probe />, { program });
    await waitFor(() => expect(polls()).toBeGreaterThanOrEqual(3), { timeout: 2000 });
  });

  it('uses the pushed values and stops polling once a masters event arrives', async () => {
    const { program, polls } = countedProgram();
    const view = renderProgram(<Probe />, { program });
    await waitFor(() => expect(polls()).toBeGreaterThanOrEqual(1));
    await sleep(60);
    act(() => view.socket.emit('playback', { grandMaster: 0.3, blackout: true }));
    await waitFor(() => expect(screen.getByLabelText('masters')).toHaveTextContent('30|true'));
    expect(readBlackout(view.queryClient)).toBe(true);
    await sleep(60); // let an in-flight poll finish
    const after = polls();
    await sleep(250);
    expect(polls()).toBe(after);
    // A later push still updates the screen.
    act(() => view.socket.emit('playback', { grandMaster: 1, blackout: false }));
    await waitFor(() => expect(screen.getByLabelText('masters')).toHaveTextContent('100|false'));
  });
});
