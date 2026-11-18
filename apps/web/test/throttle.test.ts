import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createThrottle } from '../src/lib/throttle.js';

describe('createThrottle', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends the first value at once and coalesces a burst to ~30 per second, keeping the last', () => {
    const sent: number[] = [];
    const throttle = createThrottle<number>((v) => sent.push(v), 33);
    // 100 values over one second (one every 10 ms).
    for (let i = 1; i <= 100; i++) {
      throttle.push(i);
      vi.advanceTimersByTime(10);
    }
    vi.advanceTimersByTime(100);
    expect(sent[0]).toBe(1);
    expect(sent.at(-1)).toBe(100);
    expect(sent.length).toBeLessThanOrEqual(35);
    expect(sent.length).toBeGreaterThanOrEqual(20);
    // Values only ever move forward: nothing is sent out of order.
    expect([...sent].sort((a, b) => a - b)).toEqual(sent);
  });

  it('flush sends the waiting value immediately and cancel drops it', () => {
    const sent: string[] = [];
    const throttle = createThrottle<string>((v) => sent.push(v), 1000);
    throttle.push('a');
    throttle.push('b');
    expect(sent).toEqual(['a']);
    throttle.flush();
    expect(sent).toEqual(['a', 'b']);
    throttle.push('c');
    throttle.cancel();
    vi.advanceTimersByTime(2000);
    expect(sent).toEqual(['a', 'b']);
  });
});
