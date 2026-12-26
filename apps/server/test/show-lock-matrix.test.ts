import { ACTOR_VIA, PERMISSIONS } from '@beacon/core';
import type { Actor } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { createContext } from '../src/services.js';
import { disposeAll, makeServer } from './helpers.js';

afterEach(disposeAll);

/**
 * The Show Lock policy (SPEC §3.1, §11.4), written out by hand so the matrix does not just
 * re-derive it from the command flags it is meant to check.
 *
 * - Never blocked, for anyone: reads and lock control (`show.lock`, `show.unlock`,
 *   `snapshot.create`, `system.ping`), an app offering its macros when it (re)connects
 *   (`app.announce`), the panic action `playback.restoreHouseLook` and the
 *   per-user `layout.*` preferences.
 * - Playback (GO, release, masters): blocked for `mcp` only; allowed from the UI, API tokens and
 *   control surfaces.
 * - Everything else (data edits, programmer, administration, output tests, show management,
 *   undo/redo): UI only. Blocked for `api`, `mcp` and `surface`.
 * - The server itself (`kind: 'system'`) is never blocked.
 */
const NEVER_BLOCKED = new Set([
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
const PLAYBACK = new Set([
  'cuelist.go',
  'cuelist.back',
  'cuelist.pause',
  'cuelist.jump',
  'cuelist.release',
  'cuelist.releaseAll',
  'cuelist.setMaster',
  'master.grand.set',
  'master.blackout.toggle',
  'tempo.tap',
  'tempo.set',
  'timecode.internal.start',
  'timecode.internal.stop',
  'timecode.internal.locate',
]);

type Via = (typeof ACTOR_VIA)[number];

function expectedBlocked(name: string, via: Via, kind: Actor['kind']): boolean {
  if (NEVER_BLOCKED.has(name)) return false;
  if (kind === 'system') return false;
  if (via === 'ui') return false;
  if (via !== 'mcp' && PLAYBACK.has(name)) return false;
  return true;
}

const actorFor = (
  via: Via,
  kind: Actor['kind'] = via === 'surface' ? 'surface' : 'token',
): Actor => ({
  kind,
  id: `matrix-${kind}-${via}`,
  displayName: `${kind}/${via}`,
  role: null,
  permissions: PERMISSIONS,
  via,
});

describe('Show Lock matrix: every registered command x locked x via', () => {
  it('follows the documented policy', async () => {
    const server = await makeServer();
    const { settings } = server.services.system;
    const commands = server.registry.list();
    expect(commands.length).toBeGreaterThan(80);

    // The hand-written sets only name real commands.
    for (const name of [...NEVER_BLOCKED, ...PLAYBACK]) {
      expect(server.registry.has(name), name).toBe(true);
    }

    const mismatches: string[] = [];
    for (const def of commands) {
      for (const locked of [false, true]) {
        for (const via of ACTOR_VIA) {
          const kinds: Actor['kind'][] =
            via === 'ui'
              ? ['user']
              : via === 'surface'
                ? ['surface', 'system']
                : ['token', 'system'];
          for (const kind of kinds) {
            settings.set('showLock', locked);
            const outcome = await server.registry.run(
              def.name,
              {},
              createContext(server.services, actorFor(via, kind)),
            );
            const blocked = !outcome.ok && outcome.error.code === 'SHOW_LOCKED';
            const expected = locked && expectedBlocked(def.name, via, kind);
            if (blocked !== expected) {
              mismatches.push(
                `${def.name} locked=${locked} via=${via} kind=${kind}: blocked=${blocked}, expected ${expected}`,
              );
            }
          }
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('every registered command is classified (no command silently escapes the lock)', async () => {
    const server = await makeServer();
    const unclassified = server.registry
      .list()
      .filter((def) => !NEVER_BLOCKED.has(def.name) && !def.liveOutput && !def.showEdit)
      .map((def) => def.name);
    // Read-only helpers only; anything that changes state must be liveOutput or showEdit.
    expect(unclassified).toEqual([]);
  });

  it('exempt commands are exactly those flagged, and playback commands are all live', async () => {
    const server = await makeServer();
    for (const def of server.registry.list()) {
      expect(def.showLockExempt, def.name).toBe(['playback.restoreHouseLook'].includes(def.name));
      if (def.category === 'playback') expect(def.liveOutput, def.name).toBe(true);
      if (def.category === 'admin') expect(def.showEdit, def.name).toBe(true);
    }
  });

  it('lock and unlock rules', async () => {
    const server = await makeServer();
    const { settings } = server.services.system;
    const run = (name: string, actor: Actor) =>
      server.registry.run(name, {}, createContext(server.services, actor));

    // Anyone with show.lock can lock, from any channel; the locker is recorded.
    for (const via of ACTOR_VIA) {
      settings.set('showLock', false);
      const locked = await run('show.lock', actorFor(via));
      expect(locked.ok, via).toBe(true);
      expect(settings.get('showLockedBy')?.by).toMatchObject({ via });
    }
    // Without the permission nobody can, whatever the channel.
    const weak: Actor = { ...actorFor('api'), permissions: ['show.view', 'playback.run'] };
    expect((await run('show.lock', weak)).ok).toBe(false);
    expect((await run('show.unlock', weak)).ok).toBe(false);

    // Unlocking works while locked (the lock never blocks itself) for the UI, API and surfaces,
    // but not for MCP: an AI client cannot lift the lock that restrains it.
    for (const via of ['ui', 'api', 'surface'] as const) {
      settings.set('showLock', true);
      expect((await run('show.unlock', actorFor(via))).ok, via).toBe(true);
      expect(settings.showLocked).toBe(false);
    }
    settings.set('showLock', true);
    const mcp = await run('show.unlock', actorFor('mcp'));
    expect(!mcp.ok && mcp.error.code).toBe('FORBIDDEN');
    expect(settings.showLocked).toBe(true);
  });
});
