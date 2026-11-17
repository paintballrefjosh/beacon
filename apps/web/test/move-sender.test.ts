import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MoveSender } from '../src/lib/plan/move-sender.js';
import type { MoveEntry } from '../src/lib/plan/move-sender.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(2_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(latencyMs = 0) {
  const calls: { at: number; moves: MoveEntry[] }[] = [];
  const errors: unknown[] = [];
  const sender = new MoveSender(
    async (moves) => {
      calls.push({ at: Date.now(), moves });
      if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
    },
    { onError: (e) => errors.push(e) },
  );
  return { sender, calls, errors };
}

describe('MoveSender', () => {
  it('sends the first update at once and merges later ones to at most every 50 ms', async () => {
    const { sender, calls } = setup();
    sender.push([{ id: 'a', position: { x: 1, y: 1 } }]);
    expect(calls).toHaveLength(1);
    for (let i = 2; i <= 30; i++) {
      sender.push([{ id: 'a', position: { x: i, y: i } }]);
      await vi.advanceTimersByTimeAsync(5);
    }
    // 30 pushes over ~150 ms -> the first plus about three more.
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.length).toBeLessThanOrEqual(5);
    for (let i = 1; i < calls.length; i++) {
      expect((calls[i]?.at ?? 0) - (calls[i - 1]?.at ?? 0)).toBeGreaterThanOrEqual(49);
    }
    await sender.flush();
    expect(calls[calls.length - 1]?.moves).toEqual([{ id: 'a', position: { x: 30, y: 30 } }]);
  });

  it('keeps the latest value per fixture and merges partial vectors', async () => {
    const { sender, calls } = setup();
    sender.push([{ id: 'a', position: { x: 1, y: 1 } }]);
    sender.push([
      { id: 'a', position: { x: 2 } },
      { id: 'b', position: { x: 5, y: 5 } },
    ]);
    sender.push([{ id: 'a', rotation: { z: 90 } }]);
    await sender.flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.moves).toEqual([
      { id: 'a', position: { x: 2 }, rotation: { z: 90 } },
      { id: 'b', position: { x: 5, y: 5 } },
    ]);
  });

  it('never has two requests in flight and never reorders them', async () => {
    const { sender, calls } = setup(120);
    sender.push([{ id: 'a', position: { x: 1, y: 0 } }]);
    sender.push([{ id: 'a', position: { x: 2, y: 0 } }]);
    await vi.advanceTimersByTimeAsync(60);
    sender.push([{ id: 'a', position: { x: 3, y: 0 } }]);
    expect(calls).toHaveLength(1);
    const flushed = sender.flush();
    await vi.advanceTimersByTimeAsync(500);
    await flushed;
    expect(calls.map((c) => c.moves[0]?.position?.x)).toEqual([1, 3]);
  });

  it('flush sends the final state immediately and resolves after the server answers', async () => {
    const { sender, calls } = setup(30);
    sender.push([{ id: 'a', position: { x: 1, y: 1 } }]);
    sender.push([{ id: 'a', position: { x: 9, y: 9 } }]);
    let done = false;
    void sender.flush().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
    expect(calls[calls.length - 1]?.moves[0]?.position).toEqual({ x: 9, y: 9 });
  });

  it('reports failures and keeps going', async () => {
    const errors: unknown[] = [];
    let n = 0;
    const sender = new MoveSender(
      () => {
        n += 1;
        return n === 1 ? Promise.reject(new Error('boom')) : Promise.resolve();
      },
      { onError: (e) => errors.push(e) },
    );
    sender.push([{ id: 'a', position: { x: 1 } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toHaveLength(1);
    sender.push([{ id: 'a', position: { x: 2 } }]);
    await sender.flush();
    expect(n).toBe(2);
  });

  it('cancel drops what is pending', async () => {
    const { sender, calls } = setup();
    sender.push([{ id: 'a', position: { x: 1 } }]);
    sender.push([{ id: 'a', position: { x: 2 } }]);
    sender.cancel();
    await sender.flush();
    expect(calls).toHaveLength(1);
  });
});
