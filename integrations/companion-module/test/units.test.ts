import { BeaconError } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { argsHint, builtInCommands, commandChoices, mayRun } from '../src/commands.js';
import { describeCommandError } from '../src/connection.js';
import { BeaconStore, isActive, isRunning } from '../src/store.js';
import { cuelist, descriptor, networkFailure, playbackState } from './fakes.js';

describe('store', () => {
  it('applies the REST snapshot, then cuelist events, and reports what changed', () => {
    const store = new BeaconStore();
    const changes: string[] = [];
    store.subscribe((c) => {
      for (const [key, value] of Object.entries(c)) if (value) changes.push(key);
    });
    store.applyPlaybackState(playbackState());
    expect(changes).toContain('structure');
    expect(store.cuelists().map((c) => c.number)).toEqual([1, 2]);

    changes.length = 0;
    // Same cuelists again: nothing structural.
    store.applyPlaybackState(playbackState());
    expect(changes).not.toContain('structure');

    expect(
      store.applyCuelistEvent({ cuelistId: 'cl-1' as never, activeCue: '2', progress: 0.3 }),
    ).toBe('applied');
    const info = store.byNumber(1);
    expect(info && isActive(info)).toBe(true);
    expect(info && isRunning(info)).toBe(true);
    expect(
      store.applyCuelistEvent({ cuelistId: 'nope' as never, activeCue: null, progress: 1 }),
    ).toBe('unknown-cuelist');
    // A releasing cuelist is running but no longer active.
    store.applyCuelistEvent({
      cuelistId: 'cl-1' as never,
      activeCue: '2',
      progress: 1,
      releasing: true,
    });
    const releasing = store.byNumber(1);
    expect(releasing && isActive(releasing)).toBe(false);
    expect(releasing && isRunning(releasing)).toBe(true);
  });

  it('flags a different program version so the caller can resync', () => {
    const store = new BeaconStore();
    store.applyPlaybackState(playbackState({ programVersion: 4, cuelists: [cuelist(1)] }));
    expect(
      store.applyCuelistEvent({
        cuelistId: 'cl-1' as never,
        activeCue: null,
        progress: 1,
        programVersion: 5,
      }),
    ).toBe('program-changed');
  });
});

describe('commands list', () => {
  it('shows only commands the token may run, with their arguments', () => {
    const list = [
      descriptor('b.second', 'playback.run', {
        inputSchema: { properties: { a: {}, b: {} }, required: ['a'] },
      }),
      descriptor('a.first', 'show.view'),
      descriptor('admin.only', 'users.manage'),
      descriptor('show.open', 'show.open'),
    ];
    const choices = commandChoices(list, ['show.view', 'playback.run', 'show.manage']);
    expect(choices.map((c) => c.id)).toEqual(['a.first', 'b.second', 'show.open']);
    expect(choices[1]?.label).toBe('b.second: b.second {a, b?}');
    expect(mayRun(list[2]!, ['show.view'])).toBe(false);
    expect(argsHint({})).toBe('{}');
  });

  it('the built-in list (before connecting) comes from the core definitions', () => {
    const names = builtInCommands().map((c) => c.name);
    expect(names).toContain('cuelist.go');
    expect(names).toContain('master.grand.set');
    expect(names).not.toContain('user.create');
  });
});

describe('error messages', () => {
  it.each([
    [new BeaconError('UNAUTHORIZED', 'x'), 'Token rejected'],
    [new BeaconError('FORBIDDEN', 'missing playback.run'), 'not allowed to run cuelist.go'],
    [new BeaconError('SHOW_LOCKED', 'x'), 'Show Lock is on'],
    [new BeaconError('RATE_LIMITED', 'x'), 'rate limiting'],
    [new BeaconError('VALIDATION', 'level too big'), 'level too big'],
    [networkFailure(), 'Cannot reach Beacon'],
    [new Error('boom'), 'boom'],
  ])('%s', (error, text) => {
    expect(describeCommandError('cuelist.go', error)).toContain(text);
  });
});
