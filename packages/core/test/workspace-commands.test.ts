import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  CommandRegistry,
  LAYOUT_MAX_PAYLOAD_BYTES,
  defineCommand,
  isBlockedByShowLock,
  layoutDelete,
  layoutPayloadSchema,
  layoutPublish,
  layoutSave,
  layoutSaveProblem,
  layoutSchema,
  layoutUnpublish,
  mastersEventSchema,
  newId,
  parseTopic,
  playbackRestoreHouseLook,
  playbackTopicEventSchema,
  roleSetPermissions,
  settingsPatchSchema,
  settingsSchema,
  settingsUpdate,
  showDelete,
  tokenCreate,
  tokenRevoke,
  userCreate,
  userDelete,
  userSchema,
  userSetPin,
  userUpdate,
} from '../src/index.js';
import type { Actor, LayoutId, ShowId, UserId } from '../src/index.js';

const id = <T extends string>() => newId() as unknown as T;

describe('administration command definitions', () => {
  it('map to the permissions of SPEC §2.1 and are show-edit commands', () => {
    const expected = [
      [userCreate, 'users.manage'],
      [userUpdate, 'users.manage'],
      [userDelete, 'users.manage'],
      [userSetPin, 'users.manage'],
      [roleSetPermissions, 'users.manage'],
      [tokenCreate, 'integrations.manage'],
      [tokenRevoke, 'integrations.manage'],
      [settingsUpdate, 'system.settings'],
    ] as const;
    for (const [def, permission] of expected) {
      expect(def.permission, def.name).toBe(permission);
      expect(def.category, def.name).toBe('admin');
      expect(def.undoable, def.name).toBe(false);
      expect(def.showEdit, def.name).toBe(true);
    }
  });

  it('declare their secrets', () => {
    expect(userCreate.secretInputs).toEqual(['pin', 'password']);
    expect(userUpdate.secretInputs).toEqual(['pin', 'password']);
    expect(userSetPin.secretInputs).toEqual(['pin']);
    expect(tokenCreate.secretOutputs).toEqual(['secret']);
    expect(userDelete.secretInputs).toEqual([]);
  });

  it('user.create needs exactly one credential, user.update at most one', () => {
    const base = { name: 'Sam', role: 'operator' };
    expect(userCreate.input.safeParse({ ...base, pin: '1234' }).success).toBe(true);
    expect(userCreate.input.safeParse({ ...base, password: 'long enough' }).success).toBe(true);
    expect(userCreate.input.safeParse(base).success).toBe(false);
    expect(
      userCreate.input.safeParse({ ...base, pin: '1234', password: 'long enough' }).success,
    ).toBe(false);
    expect(userCreate.input.safeParse({ ...base, pin: '12' }).success).toBe(false);
    expect(userCreate.input.parse({ ...base, pin: '1234' }).layoutLocked).toBeUndefined();

    const userId = id<UserId>();
    expect(userUpdate.input.safeParse({ userId, layoutLocked: true }).success).toBe(true);
    expect(
      userUpdate.input.safeParse({ userId, pin: '1234', password: 'long enough' }).success,
    ).toBe(false);
    expect(userSetPin.input.safeParse({ userId, pin: '12' }).success).toBe(false);
  });

  it('token.create needs a role xor a custom permission list', () => {
    expect(tokenCreate.input.safeParse({ name: 't', role: 'operator' }).success).toBe(true);
    expect(tokenCreate.input.safeParse({ name: 't', permissions: ['show.view'] }).success).toBe(
      true,
    );
    expect(tokenCreate.input.safeParse({ name: 't' }).success).toBe(false);
    expect(
      tokenCreate.input.safeParse({ name: 't', role: 'operator', permissions: ['show.view'] })
        .success,
    ).toBe(false);
    expect(tokenCreate.input.safeParse({ name: 't', permissions: [] }).success).toBe(false);
  });

  it('settings.update takes the writable settings only, with the new playback settings', () => {
    expect(
      settingsPatchSchema.safeParse({
        'playback.restoreHouseReleaseSec': 2,
        'playback.confirmReleaseAll': false,
        'playback.confirmRestoreHouse': true,
      }).success,
    ).toBe(true);
    expect(settingsPatchSchema.safeParse({ 'playback.restoreHouseReleaseSec': -1 }).success).toBe(
      false,
    );
    expect(settingsPatchSchema.safeParse({ showLock: true }).success).toBe(false);
    // What Back does on the first cue: stay (today's behavior), release or last; no `default`.
    for (const value of ['stay', 'release', 'last']) {
      expect(settingsPatchSchema.safeParse({ 'playback.backFromFirst': value }).success).toBe(true);
    }
    expect(settingsPatchSchema.safeParse({ 'playback.backFromFirst': 'default' }).success).toBe(
      false,
    );
    expect(settingsUpdate.input.safeParse({}).success).toBe(true);
    const defaults = settingsSchema.parse({});
    expect(defaults).toMatchObject({
      'playback.backFromFirst': 'stay',
      'playback.restoreHouseReleaseSec': 1,
      'playback.confirmReleaseAll': true,
      'playback.confirmRestoreHouse': false,
      showLockedBy: null,
    });
  });

  it('users carry an optional layoutLocked', () => {
    const user = userSchema.parse({
      id: id<UserId>(),
      name: 'A',
      role: 'operator',
      createdAt: new Date().toISOString(),
    });
    expect(user.layoutLocked).toBeUndefined();
  });
});

describe('layout command definitions', () => {
  it('use layout.edit for own layouts and layout.publish for role defaults, never Show Lock', () => {
    expect(layoutSave.permission).toBe('layout.edit');
    expect(layoutDelete.permission).toBe('layout.edit');
    expect(layoutPublish.permission).toBe('layout.publish');
    expect(layoutUnpublish.permission).toBe('layout.publish');
    for (const def of [layoutSave, layoutDelete, layoutPublish, layoutUnpublish]) {
      expect(def.undoable).toBe(false);
      expect(def.showEdit).toBe(false);
      expect(def.liveOutput).toBe(false);
      expect(isBlockedByShowLock(def, { kind: 'token', via: 'mcp' }, true)).toBe(false);
    }
  });

  it('layout.save validates the combinations of fields', () => {
    const layoutId = id<LayoutId>();
    const payload = { panels: [] };
    expect(layoutSave.input.safeParse({ name: 'A', payload }).success).toBe(true);
    expect(layoutSave.input.safeParse({ current: true, payload }).success).toBe(true);
    expect(layoutSave.input.safeParse({ layoutId, name: 'B' }).success).toBe(true);
    expect(layoutSave.input.safeParse({ layoutId, payload }).success).toBe(true);
    expect(layoutSave.input.safeParse({ name: 'A' }).success).toBe(false);
    expect(layoutSave.input.safeParse({ payload }).success).toBe(false);
    expect(layoutSave.input.safeParse({ layoutId }).success).toBe(false);
    expect(layoutSave.input.safeParse({ current: true }).success).toBe(false);
    expect(layoutSave.input.safeParse({ current: true, name: 'x', payload }).success).toBe(false);
    expect(layoutSave.input.safeParse({ current: true, layoutId, payload }).success).toBe(false);
    expect(layoutSaveProblem({ name: 'A', payload })).toBeNull();
    expect(layoutSaveProblem({})).toMatch(/required/);
  });

  it('limits the payload to 512 KB of JSON', () => {
    expect(layoutPayloadSchema.safeParse({ a: [1, 2, { b: null }] }).success).toBe(true);
    expect(layoutPayloadSchema.safeParse('x'.repeat(LAYOUT_MAX_PAYLOAD_BYTES)).success).toBe(false);
    expect(layoutPayloadSchema.safeParse('x'.repeat(LAYOUT_MAX_PAYLOAD_BYTES - 2)).success).toBe(
      true,
    );
    // Multi-byte characters count as bytes.
    expect(layoutPayloadSchema.safeParse('é'.repeat(LAYOUT_MAX_PAYLOAD_BYTES / 2)).success).toBe(
      false,
    );
  });

  it('layouts have a working-layout flag that defaults to false', () => {
    const layout = layoutSchema.parse({
      id: id<LayoutId>(),
      name: 'A',
      scope: 'role',
      role: 'operator',
      payload: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(layout.current).toBe(false);
  });
});

describe('playback.restoreHouseLook and show.delete', () => {
  it('is a playback.run live command that Show Lock never blocks', () => {
    expect(playbackRestoreHouseLook).toMatchObject({
      name: 'playback.restoreHouseLook',
      permission: 'playback.run',
      category: 'playback',
      liveOutput: true,
      undoable: false,
      showLockExempt: true,
    });
    expect(playbackRestoreHouseLook.input.safeParse({}).success).toBe(true);
    const out = { cuelistId: id<string>(), cueId: id<string>() };
    expect(playbackRestoreHouseLook.output.safeParse(out).success).toBe(true);
    for (const via of ['ui', 'api', 'mcp', 'surface'] as const) {
      expect(isBlockedByShowLock(playbackRestoreHouseLook, { kind: 'token', via }, true), via).toBe(
        false,
      );
    }
  });

  it('show.delete accepts force', () => {
    const showId = id<ShowId>();
    expect(showDelete.input.parse({ showId })).toEqual({ showId });
    expect(showDelete.input.parse({ showId, force: true })).toEqual({ showId, force: true });
  });
});

describe('protocol: masters events', () => {
  it('are a playback topic payload, distinguishable from cuelist events', () => {
    const masters = { type: 'masters', grandMaster: 0.5, blackout: false };
    expect(mastersEventSchema.safeParse(masters).success).toBe(true);
    expect(mastersEventSchema.safeParse({ ...masters, grandMaster: 2 }).success).toBe(false);
    expect(playbackTopicEventSchema.safeParse(masters).success).toBe(true);
    expect(
      playbackTopicEventSchema.safeParse({ cuelistId: id<string>(), activeCue: null, progress: 1 })
        .success,
    ).toBe(true);
    expect(parseTopic('playback')).toEqual({ kind: 'playback' });
  });
});

describe('registry: secrets and unknown commands', () => {
  const ping = defineCommand({
    name: 'x.secret',
    title: 'x',
    description: 'A command with a secret input.',
    category: 'system',
    permission: 'show.view',
    undoable: false,
    secretInputs: ['pin'],
    input: z.object({ pin: z.string() }),
    output: z.object({}),
  });

  it('defineCommand keeps secretInputs / secretOutputs and defaults them to none', () => {
    expect(ping.secretInputs).toEqual(['pin']);
    expect(ping.secretOutputs).toEqual([]);
    expect(Object.isFrozen(ping.secretInputs)).toBe(true);
  });

  it('reports calls to unknown commands to onUnknownCommand without running middleware', async () => {
    const seen: [string, unknown][] = [];
    const registry = new CommandRegistry({
      onUnknownCommand: (name, input) => seen.push([name, input]),
    });
    const after = vi.fn();
    registry.use({ name: 'spy', after });
    const actor: Actor = {
      kind: 'user',
      id: 'u',
      displayName: 'U',
      role: null,
      permissions: [],
      via: 'ui',
    };
    const outcome = await registry.run('nope.nothing', { a: 1 }, { actor, showLocked: false });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(seen).toEqual([['nope.nothing', { a: 1 }]]);
    expect(after).not.toHaveBeenCalled();
  });

  it('an onUnknownCommand that throws does not change the outcome', async () => {
    const registry = new CommandRegistry({
      onUnknownCommand: () => {
        throw new Error('audit down');
      },
    });
    const actor: Actor = {
      kind: 'user',
      id: 'u',
      displayName: 'U',
      role: null,
      permissions: [],
      via: 'ui',
    };
    const outcome = await registry.run('nope', {}, { actor, showLocked: false });
    expect(outcome).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});
