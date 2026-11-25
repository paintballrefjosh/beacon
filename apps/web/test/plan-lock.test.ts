import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCK_HINT_COOLDOWN_MS,
  lockHintDue,
  planLock,
  resetLockHint,
} from '../src/state/plan-lock.js';

beforeEach(() => {
  window.localStorage.clear();
  planLock.reload();
  resetLockHint();
});
afterEach(() => vi.restoreAllMocks());

describe('plan lock state', () => {
  it('starts unlocked, toggles, notifies and remembers the choice', () => {
    expect(planLock.get()).toBe(false);
    const listener = vi.fn();
    const off = planLock.subscribe(listener);
    planLock.toggle();
    expect(planLock.get()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem('beacon.planLocked')).toBe('1');
    // Setting the same value again is silent.
    planLock.set(true);
    expect(listener).toHaveBeenCalledTimes(1);
    // A reload (fresh module state) reads the stored value.
    planLock.reload();
    expect(planLock.get()).toBe(true);
    planLock.set(false);
    expect(window.localStorage.getItem('beacon.planLocked')).toBe('0');
    off();
    planLock.set(true);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => planLock.set(true)).not.toThrow();
    expect(planLock.get()).toBe(true);
    planLock.reload();
    expect(planLock.get()).toBe(false);
  });

  it('throttles the hint', () => {
    expect(lockHintDue(1000)).toBe(true);
    expect(lockHintDue(1000 + LOCK_HINT_COOLDOWN_MS - 1)).toBe(false);
    expect(lockHintDue(1000 + LOCK_HINT_COOLDOWN_MS)).toBe(true);
  });
});
