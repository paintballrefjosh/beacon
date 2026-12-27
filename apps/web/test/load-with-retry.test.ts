import { networkError } from '@beacon/client';
import { BeaconError } from '@beacon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadWithRetry } from '../src/workspace/load-with-retry.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const offline = () => Promise.reject(networkError('no answer'));
const delaysMs = [10, 20, 30];

describe('loadWithRetry', () => {
  it('returns at once when all is well', async () => {
    const load = vi.fn(() => Promise.resolve('ok'));
    expect(await loadWithRetry(load, { signal: new AbortController().signal })).toBe('ok');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps asking a server that cannot be reached, and says so after a few times', async () => {
    let up = false;
    const load = vi.fn(() => (up ? Promise.resolve('ok') : offline()));
    const onWaiting = vi.fn();
    const result = loadWithRetry(load, {
      signal: new AbortController().signal,
      onWaiting,
      delaysMs,
    });
    await vi.advanceTimersByTimeAsync(29);
    expect(load).toHaveBeenCalledTimes(2);
    expect(onWaiting).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(load.mock.calls.length).toBeGreaterThan(8);
    expect(onWaiting).toHaveBeenCalledTimes(1);
    up = true;
    await vi.advanceTimersByTimeAsync(30);
    expect(await result).toBe('ok');
  });

  it('gives up on a server that keeps answering with an error, and at once when refused', async () => {
    const run = async (code: 'INTERNAL' | 'UNAUTHORIZED') => {
      const load = vi.fn(() => Promise.reject(new BeaconError(code, 'no')));
      const result = loadWithRetry(load, { signal: new AbortController().signal, delaysMs });
      const failed = expect(result).rejects.toMatchObject({ code });
      await vi.advanceTimersByTimeAsync(1000);
      await failed;
      return load.mock.calls.length;
    };
    expect(await run('INTERNAL')).toBe(4);
    expect(await run('UNAUTHORIZED')).toBe(1);
  });

  it('stops when the page goes away', async () => {
    const stop = new AbortController();
    const load = vi.fn(offline);
    const result = loadWithRetry(load, { signal: stop.signal, delaysMs });
    await vi.advanceTimersByTimeAsync(5);
    stop.abort();
    expect(await result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
