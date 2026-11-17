import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BeaconError,
  CommandRegistry,
  defineCommand,
  type CommandContext,
  type CommandMiddleware,
} from '../src/index.js';
import { actorWith, makeCtx } from './helpers.js';

const add = defineCommand({
  name: 'test.add',
  title: 'Add',
  description: 'Adds two numbers.',
  category: 'system',
  permission: 'show.view',
  undoable: false,
  input: z.object({ a: z.number(), b: z.number().default(10) }),
  output: z.object({ sum: z.number() }),
});

const adminOnly = defineCommand({
  name: 'test.adminOnly',
  title: 'Admin only',
  description: 'Needs patch.edit.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({}),
  output: z.object({ ok: z.literal(true) }),
});

const live = defineCommand({
  name: 'test.live',
  title: 'Live',
  description: 'Affects live output.',
  category: 'output',
  permission: 'playback.run',
  undoable: false,
  liveOutput: true,
  input: z.object({}),
  output: z.object({ ok: z.literal(true) }),
});

function makeRegistry(options = {}) {
  const registry = new CommandRegistry(options);
  registry.register(add, (input) => ({ sum: input.a + input.b }));
  registry.register(adminOnly, () => ({ ok: true as const }));
  registry.register(live, () => ({ ok: true as const }));
  return registry;
}

describe('defineCommand', () => {
  it('fills defaults: liveOutput false, showEdit follows undoable', () => {
    expect(add.liveOutput).toBe(false);
    expect(add.showEdit).toBe(false);
    expect(adminOnly.showEdit).toBe(true);
    expect(live.liveOutput).toBe(true);
  });

  it('rejects malformed names', () => {
    const bad = (name: string) =>
      defineCommand({
        name,
        title: 't',
        description: 'd',
        category: 'system',
        permission: 'show.view',
        undoable: false,
        input: z.object({}),
        output: z.object({}),
      });
    expect(() => bad('Cuelist.go')).toThrow(/Invalid command name/);
    expect(() => bad('cuelist..go')).toThrow();
    expect(() => bad('cuelist_go')).toThrow();
    expect(() => bad('')).toThrow();
    expect(() => bad('undo')).not.toThrow();
    expect(() => bad('master.grand.set')).not.toThrow();
  });
});

describe('CommandRegistry.register / list', () => {
  it('registers, gets and lists definitions', () => {
    const registry = makeRegistry();
    expect(registry.has('test.add')).toBe(true);
    expect(registry.get('test.add')).toBe(add);
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.list().map((d) => d.name)).toEqual(['test.add', 'test.adminOnly', 'test.live']);
  });

  it('rejects duplicate registration', () => {
    const registry = makeRegistry();
    expect(() => registry.register(add, () => ({ sum: 0 }))).toThrow(/already registered/);
  });

  it('reports definitions with no handler', () => {
    const registry = new CommandRegistry().register(add, () => ({ sum: 0 }));
    expect(registry.missing([add, live]).map((d) => d.name)).toEqual(['test.live']);
  });
});

describe('CommandRegistry.execute', () => {
  it('executes successfully, applying input defaults', async () => {
    const registry = makeRegistry();
    await expect(registry.execute(add, { a: 1 }, makeCtx())).resolves.toEqual({ sum: 11 });
    await expect(registry.execute('test.add', { a: 1, b: 2 }, makeCtx())).resolves.toEqual({
      sum: 3,
    });
  });

  it('supports async handlers and passes the context through', async () => {
    const registry = new CommandRegistry<CommandContext & { tag: string }>();
    registry.register(add, async (input, ctx) => {
      await Promise.resolve();
      return { sum: input.a + ctx.tag.length };
    });
    const ctx = { ...makeCtx(), tag: 'abc' };
    await expect(registry.execute(add, { a: 1 }, ctx)).resolves.toEqual({ sum: 4 });
  });

  it('throws NOT_FOUND for an unknown command', async () => {
    const registry = makeRegistry();
    await expect(registry.execute('nope.nothing', {}, makeCtx())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('throws FORBIDDEN without the permission', async () => {
    const registry = makeRegistry();
    const ctx = makeCtx({ role: 'programmer' });
    const error = await registry.execute(adminOnly, {}, ctx).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BeaconError);
    expect(error).toMatchObject({ code: 'FORBIDDEN' });
    expect((error as BeaconError).message).toContain('patch.edit');
  });

  it('uses the actor permission list, not the role label', async () => {
    const registry = makeRegistry();
    const token = actorWith(['patch.edit']);
    await expect(
      registry.execute(adminOnly, {}, { actor: token, showLocked: false }),
    ).resolves.toEqual({ ok: true });
    const weak = actorWith(['show.view']);
    await expect(
      registry.execute(adminOnly, {}, { actor: weak, showLocked: false }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('throws UNAUTHORIZED when there is no actor', async () => {
    const registry = makeRegistry();
    const ctx = { showLocked: false } as unknown as CommandContext;
    await expect(registry.execute(add, { a: 1 }, ctx)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('throws VALIDATION with useful issues', async () => {
    const registry = makeRegistry();
    const error = (await registry
      .execute('test.add', { a: 'x', extra: 1 }, makeCtx())
      .catch((e: unknown) => e)) as BeaconError;
    expect(error.code).toBe('VALIDATION');
    expect(error.issues).toBeDefined();
    const issue = error.issues?.find((i) => i.path[0] === 'a');
    expect(issue).toBeDefined();
    expect(issue?.message).toMatch(/number/i);
    expect(error.toJSON()).toMatchObject({ code: 'VALIDATION' });
    expect(error.toJSON().issues?.length).toBeGreaterThan(0);
  });

  it('checks permission before validating input', async () => {
    const registry = makeRegistry();
    await expect(
      registry.execute('test.adminOnly', 'garbage', makeCtx({ role: 'operator' })),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('wraps unexpected handler errors as INTERNAL without leaking the message', async () => {
    const registry = new CommandRegistry();
    registry.register(add, () => {
      throw new Error('secret db path /var/x');
    });
    const error = (await registry
      .execute(add, { a: 1 }, makeCtx())
      .catch((e: unknown) => e)) as BeaconError;
    expect(error.code).toBe('INTERNAL');
    expect(error.message).not.toContain('secret');
    expect(error.cause).toBeInstanceOf(Error);
  });

  it('passes through BeaconErrors thrown by handlers', async () => {
    const registry = new CommandRegistry();
    registry.register(add, () => {
      throw BeaconError.conflict('already exists', { id: '1' });
    });
    await expect(registry.execute(add, { a: 1 }, makeCtx())).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { id: '1' },
    });
  });

  it('validates output when enabled (INTERNAL) and skips it when disabled', async () => {
    const bad = () => ({ sum: 'nope' }) as unknown as { sum: number };
    const strict = new CommandRegistry({ validateOutput: true }).register(add, bad);
    await expect(strict.execute(add, { a: 1 }, makeCtx())).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    const lax = new CommandRegistry({ validateOutput: false }).register(add, bad);
    await expect(lax.execute(add, { a: 1 }, makeCtx())).resolves.toEqual({ sum: 'nope' });
  });

  it('run() returns an outcome instead of throwing', async () => {
    const registry = makeRegistry();
    const ok = await registry.run('test.add', { a: 1 }, makeCtx());
    expect(ok).toEqual({ ok: true, output: { sum: 11 } });
    const fail = await registry.run('test.add', {}, makeCtx());
    expect(fail.ok).toBe(false);
    if (!fail.ok) expect(fail.error.code).toBe('VALIDATION');
  });
});

describe('middleware', () => {
  function recorder(name: string, log: string[]): CommandMiddleware {
    return {
      name,
      before: (call) => {
        log.push(`${name}.before`);
        call.scratch.set(name, true);
      },
      after: (call, outcome) => {
        log.push(`${name}.after:${outcome.ok ? 'ok' : outcome.error.code}`);
      },
    };
  }

  it('runs before hooks in order, then the handler, then after hooks in reverse', async () => {
    const log: string[] = [];
    const registry = new CommandRegistry();
    registry.use(recorder('A', log)).use(recorder('B', log));
    registry.register(add, (input) => {
      log.push('handler');
      return { sum: input.a };
    });
    await registry.execute(add, { a: 1 }, makeCtx());
    expect(log).toEqual(['A.before', 'B.before', 'handler', 'B.after:ok', 'A.after:ok']);
  });

  it('exposes validated input and shared scratch state', async () => {
    const seen: unknown[] = [];
    const registry = new CommandRegistry();
    registry.use({
      name: 'capture',
      before: (call) => {
        call.scratch.set('input', call.input);
      },
      after: (call, outcome) => {
        seen.push(call.scratch.get('input'), outcome.ok && outcome.output, call.rawInput);
      },
    });
    registry.register(add, (input) => ({ sum: input.a + input.b }));
    await registry.execute(add, { a: 1 }, makeCtx());
    expect(seen).toEqual([{ a: 1, b: 10 }, { sum: 11 }, { a: 1 }]);
  });

  it('runs after hooks for gate rejections but not before hooks or the handler', async () => {
    const log: string[] = [];
    const handler = vi.fn(() => ({ ok: true as const }));
    const registry = new CommandRegistry();
    registry.use(recorder('A', log));
    registry.register(adminOnly, handler);

    await registry.run('test.adminOnly', {}, makeCtx({ role: 'operator' }));
    expect(log).toEqual(['A.after:FORBIDDEN']);
    expect(handler).not.toHaveBeenCalled();

    log.length = 0;
    await registry.run('test.adminOnly', { x: 1 }, makeCtx({ role: 'admin' }));
    // Unknown keys are stripped by zod, so this succeeds.
    expect(log).toEqual(['A.before', 'A.after:ok']);
  });

  it('a throwing before hook aborts the call and still triggers after hooks', async () => {
    const log: string[] = [];
    const handler = vi.fn(() => ({ sum: 1 }));
    const registry = new CommandRegistry();
    registry.use(recorder('A', log));
    registry.use({
      name: 'limiter',
      before: () => {
        throw BeaconError.rateLimited();
      },
    });
    registry.register(add, handler);
    await expect(registry.execute(add, { a: 1 }, makeCtx())).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
    expect(handler).not.toHaveBeenCalled();
    expect(log).toEqual(['A.before', 'A.after:RATE_LIMITED']);
  });

  it('an unknown command runs no hooks', async () => {
    const log: string[] = [];
    const registry = new CommandRegistry().use(recorder('A', log));
    await registry.run('nope', {}, makeCtx());
    expect(log).toEqual([]);
  });

  it('errors thrown in after hooks do not change the outcome', async () => {
    const onMiddlewareError = vi.fn();
    const registry = new CommandRegistry({ onMiddlewareError });
    registry.use({
      name: 'bad-audit',
      after: () => {
        throw new Error('disk full');
      },
    });
    registry.register(add, (input) => ({ sum: input.a }));
    await expect(registry.execute(add, { a: 7 }, makeCtx())).resolves.toEqual({ sum: 7 });
    expect(onMiddlewareError).toHaveBeenCalledOnce();
    expect(onMiddlewareError.mock.calls[0]?.[1]).toBe('bad-audit');
  });

  it('after hooks see handler failures', async () => {
    const outcomes: string[] = [];
    const registry = new CommandRegistry();
    registry.use({
      name: 'audit',
      after: (_call, outcome) => {
        outcomes.push(outcome.ok ? 'ok' : outcome.error.code);
      },
    });
    registry.register(add, () => {
      throw new Error('boom');
    });
    await registry.run('test.add', { a: 1 }, makeCtx());
    expect(outcomes).toEqual(['INTERNAL']);
  });
});

describe('Show Lock integration', () => {
  it('blocks a live-output command for API actors, allows it for the UI', async () => {
    const registry = makeRegistry();
    const api = { actor: actorWith(['playback.run'], 'api'), showLocked: true };
    await expect(registry.execute(live, {}, api)).rejects.toMatchObject({ code: 'SHOW_LOCKED' });
    const ui = makeCtx({ role: 'operator', via: 'ui' }, { showLocked: true });
    await expect(registry.execute(live, {}, ui)).resolves.toEqual({ ok: true });
  });

  it('permission failures win over Show Lock', async () => {
    const registry = makeRegistry();
    const api = { actor: actorWith(['show.view'], 'api'), showLocked: true };
    await expect(registry.execute(live, {}, api)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('does not block read-only commands', async () => {
    const registry = makeRegistry();
    const api = { actor: actorWith(['show.view'], 'mcp'), showLocked: true };
    await expect(registry.execute(add, { a: 1 }, api)).resolves.toEqual({ sum: 11 });
  });
});
