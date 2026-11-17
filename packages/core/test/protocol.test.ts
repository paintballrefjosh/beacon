import { describe, expect, it } from 'vitest';
import {
  BeaconError,
  EVENT_DATA_SCHEMAS,
  clientMessageSchema,
  engineEventSchema,
  errorMessageSchema,
  eventMessageSchema,
  newId,
  parseTopic,
  playbackEventSchema,
  resultMessageSchema,
  serverMessageSchema,
  showChangeEventSchema,
  topicSchema,
} from '../src/index.js';
import type { CuelistId } from '../src/index.js';

const actor = { kind: 'user', id: 'u1', displayName: 'Sarah', via: 'ui' } as const;

describe('client messages', () => {
  it('parses subscribe / unsubscribe', () => {
    const sub = clientMessageSchema.parse({
      type: 'subscribe',
      topics: ['playback', 'show.changes', 'output:1-4', 'state:fixtures', 'rdm', 'audit'],
    });
    expect(sub.type).toBe('subscribe');
    expect(clientMessageSchema.safeParse({ type: 'unsubscribe', topics: ['rdm'] }).success).toBe(
      true,
    );
  });

  it('rejects unknown or malformed topics and empty lists', () => {
    for (const topics of [['nope'], ['output:'], ['output:0'], ['output:a-b'], [], ['output:1-']]) {
      expect(
        clientMessageSchema.safeParse({ type: 'subscribe', topics }).success,
        JSON.stringify(topics),
      ).toBe(false);
    }
  });

  it('parses a command and defaults input to {}', () => {
    const msg = clientMessageSchema.parse({ type: 'command', id: 'c1', name: 'cuelist.go' });
    expect(msg).toEqual({ type: 'command', id: 'c1', name: 'cuelist.go', input: {} });
    const withInput = clientMessageSchema.parse({
      type: 'command',
      id: 'c2',
      name: 'cuelist.go',
      input: { cuelistId: newId<CuelistId>() },
    });
    expect(withInput.type === 'command' && withInput.input).toMatchObject({
      cuelistId: expect.any(String) as string,
    });
  });

  it('requires an id and name on commands, and rejects unknown types', () => {
    expect(clientMessageSchema.safeParse({ type: 'command', name: 'x' }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ type: 'command', id: 'c1' }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ type: 'command', id: '', name: 'x' }).success).toBe(
      false,
    );
    expect(clientMessageSchema.safeParse({ type: 'hello' }).success).toBe(false);
    expect(clientMessageSchema.safeParse('subscribe').success).toBe(false);
  });
});

describe('server messages', () => {
  it('parses success and error results', () => {
    expect(
      resultMessageSchema.parse({ type: 'result', id: 'c1', ok: true, output: { a: 1 } }),
    ).toMatchObject({ ok: true });
    const err = BeaconError.forbidden().toJSON();
    const fail = resultMessageSchema.parse({ type: 'result', id: 'c1', ok: false, error: err });
    expect(fail.ok).toBe(false);
    expect(resultMessageSchema.safeParse({ type: 'result', id: 'c1', ok: false }).success).toBe(
      false,
    );
    expect(
      resultMessageSchema.safeParse({
        type: 'result',
        id: 'c1',
        ok: false,
        error: { code: 'WAT', message: 'x' },
      }).success,
    ).toBe(false);
  });

  it('parses events and protocol errors via the server union', () => {
    expect(
      serverMessageSchema.parse({ type: 'event', topic: 'playback', data: { x: 1 } }).type,
    ).toBe('event');
    expect(
      serverMessageSchema.parse({ type: 'error', error: BeaconError.unauthorized().toJSON() }).type,
    ).toBe('error');
    expect(serverMessageSchema.parse({ type: 'result', id: '1', ok: true }).type).toBe('result');
    expect(serverMessageSchema.safeParse({ type: 'nope' }).success).toBe(false);
    expect(eventMessageSchema.safeParse({ type: 'event', data: 1 }).success).toBe(false);
    expect(errorMessageSchema.safeParse({ type: 'error' }).success).toBe(false);
  });
});

describe('topics', () => {
  it('parses topics', () => {
    expect(parseTopic('playback')).toEqual({ kind: 'playback' });
    expect(parseTopic('output:3')).toEqual({ kind: 'output', from: 3, to: 3 });
    expect(parseTopic('output:1-4')).toEqual({ kind: 'output', from: 1, to: 4 });
    expect(parseTopic('output:4-1')).toBeNull();
    expect(parseTopic('bogus')).toBeNull();
    expect(topicSchema.safeParse('state:fixtures').success).toBe(true);
  });

  it('knows the engine topics', () => {
    expect(parseTopic('engine.stats')).toEqual({ kind: 'engine.stats' });
    expect(parseTopic('engine.events')).toEqual({ kind: 'engine.events' });
    expect(topicSchema.safeParse('engine.stats').success).toBe(true);
    expect(topicSchema.safeParse('engine.events').success).toBe(true);
    expect(topicSchema.safeParse('engine.nope').success).toBe(false);
    expect(topicSchema.safeParse('engineXstats').success).toBe(false);
    expect(
      clientMessageSchema.safeParse({ type: 'subscribe', topics: ['engine.stats', 'output:1'] })
        .success,
    ).toBe(true);
  });

  it('validates engine.events payloads', () => {
    expect(
      engineEventSchema.safeParse({ type: 'error', message: 'sink failed', fatal: false }).success,
    ).toBe(true);
    expect(
      engineEventSchema.safeParse({ type: 'restart', restarts: 1, reason: 'stalled', downMs: 120 })
        .success,
    ).toBe(true);
    expect(engineEventSchema.safeParse({ type: 'restart' }).success).toBe(false);
  });
});

describe('event payloads', () => {
  const change = {
    entity: 'cue',
    op: 'update',
    ids: ['5'],
    parentId: 'list',
    patch: [
      { op: 'replace', path: '/name', value: 'Walk-in' },
      { op: 'add', path: '/values/abc', value: { Dimmer: { kind: 'raw', value: 1 } } },
      { op: 'remove', path: '/notes' },
      { op: 'move', from: '/a', path: '/b' },
    ],
    actor,
    revision: 12,
  };

  it('accepts a show.changes payload', () => {
    expect(showChangeEventSchema.parse(change).patch).toHaveLength(4);
    expect(
      showChangeEventSchema.parse({
        entity: 'cue',
        op: 'create',
        ids: ['a'],
        patch: [{ op: 'add', path: '', value: { id: 'a' } }],
        actor,
      }).op,
    ).toBe('create');
    expect(showChangeEventSchema.safeParse({ ...change, op: 'delete', patch: [] }).success).toBe(
      true,
    );
  });

  it('rejects bad show.changes payloads', () => {
    expect(showChangeEventSchema.safeParse({ ...change, entity: 'spaceship' }).success).toBe(false);
    expect(showChangeEventSchema.safeParse({ ...change, op: 'merge' }).success).toBe(false);
    expect(showChangeEventSchema.safeParse({ ...change, ids: [] }).success).toBe(false);
    expect(showChangeEventSchema.safeParse({ ...change, actor: undefined }).success).toBe(false);
    expect(
      showChangeEventSchema.safeParse({
        ...change,
        patch: [{ op: 'replace', path: 'name', value: 1 }],
      }).success,
    ).toBe(false);
    expect(
      showChangeEventSchema.safeParse({ ...change, patch: [{ op: 'frobnicate', path: '/a' }] })
        .success,
    ).toBe(false);
    expect(
      showChangeEventSchema.safeParse({ ...change, patch: [{ op: 'move', path: '/b' }] }).success,
    ).toBe(false);
  });

  it('the actor in events never carries permissions', () => {
    const parsed = showChangeEventSchema.parse({
      ...change,
      actor: { ...actor, permissions: ['patch.edit'], role: 'admin' },
    });
    expect(parsed.actor).not.toHaveProperty('permissions');
  });

  it('parses playback events', () => {
    const data = { cuelistId: newId<CuelistId>(), activeCue: '5', progress: 0.42 };
    expect(playbackEventSchema.parse(data)).toEqual(data);
    expect(EVENT_DATA_SCHEMAS.playback.safeParse({ ...data, progress: 2 }).success).toBe(false);
    expect(playbackEventSchema.safeParse({ ...data, activeCue: null }).success).toBe(true);
  });
});
