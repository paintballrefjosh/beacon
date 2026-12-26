import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  cuelistGo,
  isBlockedByShowLock,
  masterGrandSet,
  outputSetChannelTest,
  showLock,
  showUnlock,
  snapshotCreate,
  systemPing,
  undo,
} from '../src/index.js';
import type { Actor } from '../src/index.js';

const actor = (kind: Actor['kind'], via: Actor['via']) => ({ kind, via });

describe('isBlockedByShowLock', () => {
  it('never blocks when Show Lock is off', () => {
    for (const def of ALL_COMMAND_DEFINITIONS) {
      for (const via of ['ui', 'api', 'mcp', 'surface'] as const) {
        expect(isBlockedByShowLock(def, actor('token', via), false)).toBe(false);
      }
    }
  });

  describe('live-output commands', () => {
    it('are blocked for api and mcp actors, but tokens may run playback', () => {
      expect(isBlockedByShowLock(outputSetChannelTest, actor('token', 'api'), true)).toBe(true);
      expect(isBlockedByShowLock(outputSetChannelTest, actor('token', 'mcp'), true)).toBe(true);
      expect(isBlockedByShowLock(cuelistGo, actor('token', 'api'), true)).toBe(false);
      expect(isBlockedByShowLock(cuelistGo, actor('token', 'mcp'), true)).toBe(true);
    });

    it('are allowed from the UI', () => {
      expect(isBlockedByShowLock(cuelistGo, actor('user', 'ui'), true)).toBe(false);
      expect(isBlockedByShowLock(outputSetChannelTest, actor('user', 'ui'), true)).toBe(false);
    });

    it('playback is allowed from trusted surfaces, other live commands are not', () => {
      expect(isBlockedByShowLock(cuelistGo, actor('surface', 'surface'), true)).toBe(false);
      expect(isBlockedByShowLock(masterGrandSet, actor('surface', 'surface'), true)).toBe(false);
      expect(isBlockedByShowLock(outputSetChannelTest, actor('surface', 'surface'), true)).toBe(
        true,
      );
    });

    it('are allowed for the system actor', () => {
      expect(isBlockedByShowLock(cuelistGo, actor('system', 'api'), true)).toBe(false);
    });
  });

  describe('show-edit commands', () => {
    it('are blocked for api/mcp/surface, allowed from the UI', () => {
      expect(isBlockedByShowLock(undo, actor('token', 'api'), true)).toBe(true);
      expect(isBlockedByShowLock(undo, actor('token', 'mcp'), true)).toBe(true);
      expect(isBlockedByShowLock(undo, actor('surface', 'surface'), true)).toBe(true);
      expect(isBlockedByShowLock(undo, actor('user', 'ui'), true)).toBe(false);
    });
  });

  describe('exempt commands', () => {
    it('show.lock / show.unlock / snapshot.create / system.ping are never blocked', () => {
      for (const def of [showLock, showUnlock, snapshotCreate, systemPing]) {
        for (const via of ['ui', 'api', 'mcp', 'surface'] as const) {
          expect(isBlockedByShowLock(def, actor('token', via), true)).toBe(false);
        }
      }
    });
  });

  it('classifies every built-in command as exactly one of: exempt, live, or edit', () => {
    const exempt = new Set([
      'show.lock',
      'show.unlock',
      'snapshot.create',
      'system.ping',
      'app.announce',
      'playback.restoreHouseLook',
      'layout.save',
      'layout.delete',
      'layout.publish',
      'layout.unpublish',
    ]);
    for (const def of ALL_COMMAND_DEFINITIONS) {
      const blocked = isBlockedByShowLock(def, actor('token', 'mcp'), true);
      expect(blocked, def.name).toBe(!exempt.has(def.name));
    }
  });
});
