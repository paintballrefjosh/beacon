import type { ShowChangeEvent } from '@beacon/core';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { changeWatch } from '../src/state/change-watch.js';
import { cueFocus, useCueFocus } from '../src/state/cue-focus.js';

beforeEach(() => cueFocus.clear());

describe('cue focus store', () => {
  it('starts with nothing focused', () => {
    expect(cueFocus.get()).toEqual({ cuelistId: null, cueId: null });
  });

  it('focuses a cue together with its cuelist', () => {
    cueFocus.focusCue('list-1', 'cue-1');
    expect(cueFocus.get()).toEqual({ cuelistId: 'list-1', cueId: 'cue-1' });
  });

  it('keeps the focused cue when the same cuelist is focused again, and forgets it otherwise', () => {
    cueFocus.focusCue('list-1', 'cue-1');
    cueFocus.focusCuelist('list-1');
    expect(cueFocus.get().cueId).toBe('cue-1');
    cueFocus.focusCuelist('list-2');
    expect(cueFocus.get()).toEqual({ cuelistId: 'list-2', cueId: null });
    cueFocus.focusCuelist(null);
    expect(cueFocus.get()).toEqual({ cuelistId: null, cueId: null });
  });

  it('only notifies subscribers when the focus changes', () => {
    const listener = vi.fn();
    const off = cueFocus.subscribe(listener);
    cueFocus.focusCue('a', 'b');
    cueFocus.focusCue('a', 'b');
    expect(listener).toHaveBeenCalledTimes(1);
    cueFocus.clear();
    cueFocus.clear();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    cueFocus.focusCue('a', 'b');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('forgets a cuelist that no longer exists, and a cue that is gone but keeps its cuelist', () => {
    cueFocus.focusCue('list-1', 'cue-1');
    cueFocus.retainCuelists(new Set(['list-1', 'list-2']));
    expect(cueFocus.get().cuelistId).toBe('list-1');
    cueFocus.retainCues('list-1', new Set(['cue-2']));
    expect(cueFocus.get()).toEqual({ cuelistId: 'list-1', cueId: null });
    cueFocus.retainCuelists(new Set(['list-2']));
    expect(cueFocus.get()).toEqual({ cuelistId: null, cueId: null });
  });

  it('ignores cue retention for a cuelist that is not focused', () => {
    cueFocus.focusCue('list-1', 'cue-1');
    cueFocus.retainCues('list-2', new Set());
    expect(cueFocus.get().cueId).toBe('cue-1');
  });

  it('re-renders hook users, which is how the Cue Sheet follows the Cuelists panel', () => {
    const { result } = renderHook(() => useCueFocus());
    expect(result.current.cuelistId).toBeNull();
    act(() => cueFocus.focusCue('list-1', 'cue-9'));
    expect(result.current).toEqual({ cuelistId: 'list-1', cueId: 'cue-9' });
  });
});

describe('change watch', () => {
  const event = (
    entity: 'cue' | 'cuelist' | 'group',
    ids: string[],
    parentId?: string,
  ): ShowChangeEvent => ({
    entity,
    op: 'update' as const,
    ids,
    ...(parentId ? { parentId } : {}),
    patch: [],
    actor: { kind: 'user' as const, id: 'u', displayName: 'U', via: 'ui' as const },
  });

  it('is silent while no panel shows the entity', () => {
    expect(changeWatch.isWatched(event('group', ['g']))).toBe(false);
  });

  it('matches cue changes by the cuelist a panel shows', () => {
    const off = changeWatch.watch({ entity: 'cue', cuelistId: 'list-1' });
    expect(changeWatch.isWatched(event('cue', ['c'], 'list-1'))).toBe(true);
    expect(changeWatch.isWatched(event('cue', ['c'], 'list-2'))).toBe(false);
    // An event without a parent cannot be ruled out, so it counts.
    expect(changeWatch.isWatched(event('cue', ['c']))).toBe(true);
    expect(changeWatch.isWatched(event('group', ['g']))).toBe(false);
    off();
    expect(changeWatch.isWatched(event('cue', ['c'], 'list-1'))).toBe(false);
  });

  it('watches one cuelist or all of them', () => {
    const one = changeWatch.watch({ entity: 'cuelist', id: 'list-1' });
    expect(changeWatch.isWatched(event('cuelist', ['list-1']))).toBe(true);
    expect(changeWatch.isWatched(event('cuelist', ['list-2']))).toBe(false);
    const all = changeWatch.watch({ entity: 'cuelist', id: null });
    expect(changeWatch.isWatched(event('cuelist', ['list-2']))).toBe(true);
    one();
    all();
  });

  it('counts two panels watching the same thing separately', () => {
    const a = changeWatch.watch({ entity: 'group' });
    const b = changeWatch.watch({ entity: 'group' });
    a();
    expect(changeWatch.isWatched(event('group', ['g']))).toBe(true);
    b();
    expect(changeWatch.isWatched(event('group', ['g']))).toBe(false);
  });
});
