import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  commandDescriptorSchema,
  cueApprove,
  cueReject,
  cueReviewSchema,
  cueSchema,
  describeCommand,
  getCommandDefinition,
  newId,
  writableSettingsSchema,
} from '../src/index.js';
import type { CueId, CuelistId } from '../src/index.js';

const get = (name: string) => {
  const def = getCommandDefinition(name);
  if (!def) throw new Error(`no command ${name}`);
  return def;
};

describe('MCP flags on command definitions', () => {
  it('are explicit: administration and secret-bearing commands opt out of MCP', () => {
    const excluded = ALL_COMMAND_DEFINITIONS.filter((d) => !d.mcp).map((d) => d.name);
    for (const name of [
      'user.create',
      'user.setPin',
      'role.setPermissions',
      'token.create',
      'token.revoke',
      'settings.update',
      'layout.save',
      'show.delete',
      'snapshot.restore',
      'show.unlock',
      'output.setChannelTest',
      'cue.approve',
      'cue.reject',
    ]) {
      expect(excluded, name).toContain(name);
    }
    // Everything a programmer does stays available.
    for (const name of [
      'cue.record',
      'programmer.setColor',
      'cuelist.go',
      'cuelist.pause',
      'undo',
      'preset.record',
    ]) {
      expect(get(name).mcp, name).toBe(true);
    }
  });

  it('carry safety hints used for tool annotations', () => {
    expect(get('system.ping').readOnly).toBe(true);
    expect(get('cue.delete').destructive).toBe(true);
    expect(get('cue.create').destructive).toBe(false);
    expect(get('cue.update').idempotent).toBe(true);
    for (const def of ALL_COMMAND_DEFINITIONS) {
      expect(!(def.readOnly && def.destructive), def.name).toBe(true);
    }
  });

  it('are part of the public command descriptor', () => {
    const descriptor = describeCommand(get('show.delete'));
    expect(descriptor).toMatchObject({ mcp: false, destructive: true });
    expect(commandDescriptorSchema.safeParse(descriptor).success).toBe(true);
    expect(describeCommand(get('system.ping'))).toMatchObject({ mcp: true, readOnly: true });
  });
});

describe('review commands and cue field', () => {
  it('cue.approve and cue.reject take a cuelist and cue ids, and need program.edit', () => {
    const cuelistId = newId<CuelistId>();
    const cueId = newId<CueId>();
    for (const def of [cueApprove, cueReject]) {
      expect(def.permission).toBe('program.edit');
      expect(def.undoable).toBe(true);
      expect(def.mcp).toBe(false);
      expect(def.input.safeParse({ cuelistId, cueIds: [cueId] }).success).toBe(true);
      expect(def.input.safeParse({ cuelistId, cueIds: [] }).success).toBe(false);
      expect(def.input.safeParse({ cuelistId }).success).toBe(false);
    }
  });

  it('a cue may carry a pending review with the previous version', () => {
    const review = {
      status: 'pending',
      by: { kind: 'token', id: 't1', displayName: 'Claude' },
      at: '2026-11-18T10:00:00.000Z',
      previous: null,
    };
    expect(cueReviewSchema.safeParse(review).success).toBe(true);
    expect(cueReviewSchema.safeParse({ ...review, status: 'rejected' }).success).toBe(false);
    expect(cueReviewSchema.safeParse({ ...review, previous: undefined }).success).toBe(false);
    expect(cueSchema.shape.review.safeParse(undefined).success).toBe(true);
  });
});

describe('MCP settings', () => {
  it('default to enabled, review required and 120 calls a minute', () => {
    const settings = writableSettingsSchema.parse({});
    expect(settings['mcp.enabled']).toBe(true);
    expect(settings['mcp.requireReview']).toBe(true);
    expect(settings['mcp.rateLimitPerMinute']).toBe(120);
    expect(settings['mcp.allowedOrigins']).toEqual([]);
    expect(writableSettingsSchema.safeParse({ 'mcp.rateLimitPerMinute': 0 }).success).toBe(false);
  });
});
