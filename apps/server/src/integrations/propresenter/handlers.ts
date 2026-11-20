import {
  BeaconError,
  newId,
  propresenterCreate,
  propresenterDelete,
  propresenterTriggerCreate,
  propresenterTriggerDelete,
  propresenterTriggerReorder,
  propresenterTriggerUpdate,
  propresenterUpdate,
  proPresenterConnectionSchema,
  proPresenterTriggerSchema,
} from '@beacon/core';
import type {
  CommandRegistry,
  ProPresenterConnection,
  ProPresenterConnectionId,
  ProPresenterTrigger,
  ProPresenterTriggerId,
  ShowId,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import type { ServerContext } from '../../services.js';
import { EntityWriter } from '../../undo/doc-tables.js';
import { SYSTEM_SCOPE_ID } from '../../undo/recorder.js';
import { getTrigger, listTriggers } from './store.js';

/** Validate a stored/merged document, turning a zod failure into a VALIDATION error. */
function validated<T>(
  schema: {
    safeParse(data: unknown): { success: true; data: T } | { success: false; error: unknown };
  },
  value: unknown,
  what: string,
): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = (result.error as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
  throw BeaconError.validation(
    `Invalid ${what}`,
    (issues ?? []).map((i) => ({ path: i.path.map(String), message: i.message })),
  );
}

/** The open show's database and a writer for its trigger table. */
function openShow(ctx: ServerContext): { showId: ShowId; db: Db; writer: EntityWriter } {
  const showId = ctx.services.system.settings.currentShowId;
  if (!showId) throw BeaconError.conflict('No show is open. Open a show to edit its triggers.');
  const db = ctx.services.catalog.shows.handle(showId);
  return { showId, db, writer: new EntityWriter(ctx.recorder, 'show', showId, db) };
}

const triggerLabel = (t: Pick<ProPresenterTrigger, 'name' | 'match'>): string =>
  t.name ?? `${t.match.event} trigger`;

/** Bind the ProPresenter commands (`propresenter.*`, `propresenterTrigger.*`; SPEC §12.2). */
export function registerProPresenterHandlers(registry: CommandRegistry<ServerContext>): void {
  const assertCommand = (name: string): void => {
    if (!registry.has(name)) {
      throw BeaconError.validation(`Command "${name}" is not a known command`, [
        { path: ['action', 'command'], message: 'unknown command' },
      ]);
    }
  };
  const assertTrigger = (
    trigger: Omit<ProPresenterTrigger, 'id' | 'order'>,
    ctx: ServerContext,
  ) => {
    if (trigger.action.kind === 'command') assertCommand(trigger.action.command);
    if (trigger.connectionId !== undefined) {
      ctx.services.propresenter.connections.require(trigger.connectionId);
    }
  };

  const connectionWriter = (ctx: ServerContext): EntityWriter =>
    new EntityWriter(ctx.recorder, 'system', SYSTEM_SCOPE_ID, ctx.services.system.db);

  // ---- connections -------------------------------------------------------------------------

  registry.register(propresenterCreate, (input, ctx) => {
    const connection: ProPresenterConnection = validated(
      proPresenterConnectionSchema,
      { id: newId<ProPresenterConnectionId>(), ...input },
      'ProPresenter connection',
    );
    const writer = connectionWriter(ctx);
    ctx.services.system.db.transaction(() =>
      writer.put('propresenter_connections', connection, null),
    )();
    ctx.recorder.summary = `Added ProPresenter connection "${connection.name}"`;
    return connection;
  });

  registry.register(propresenterUpdate, (input, ctx) => {
    const current = ctx.services.propresenter.connections.require(input.connectionId);
    const { connectionId: _id, ...rest } = input;
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(rest)) if (value !== undefined) merged[key] = value;
    const next = validated(proPresenterConnectionSchema, merged, 'ProPresenter connection');
    const writer = connectionWriter(ctx);
    ctx.services.system.db.transaction(() =>
      writer.put('propresenter_connections', next, current),
    )();
    ctx.recorder.summary = `Updated ProPresenter connection "${next.name}"`;
    return next;
  });

  registry.register(propresenterDelete, (input, ctx) => {
    const connection = ctx.services.propresenter.connections.require(input.connectionId);
    const writer = connectionWriter(ctx);
    ctx.services.system.db.transaction(() =>
      writer.remove('propresenter_connections', [connection]),
    )();
    ctx.recorder.summary = `Deleted ProPresenter connection "${connection.name}"`;
    return { connectionId: connection.id, deleted: true as const };
  });

  // ---- triggers ----------------------------------------------------------------------------

  registry.register(propresenterTriggerCreate, (input, ctx) => {
    const { db, writer } = openShow(ctx);
    assertTrigger(input, ctx);
    const existing = listTriggers(db);
    const order = input.order ?? existing.reduce((max, t) => Math.max(max, t.order + 1), 0);
    const trigger: ProPresenterTrigger = validated(
      proPresenterTriggerSchema,
      { id: newId<ProPresenterTriggerId>(), ...input, order },
      'ProPresenter trigger',
    );
    db.transaction(() => writer.put('propresenter_triggers', trigger, null))();
    ctx.recorder.summary = `Added ProPresenter trigger "${triggerLabel(trigger)}"`;
    return trigger;
  });

  registry.register(propresenterTriggerUpdate, (input, ctx) => {
    const { db, writer } = openShow(ctx);
    const current = getTrigger(db, input.triggerId);
    if (!current) throw BeaconError.notFound('Trigger not found', { triggerId: input.triggerId });
    const { triggerId: _id, name, connectionId, continue: cont, ...rest } = input;
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(rest)) if (value !== undefined) merged[key] = value;
    const optional: [string, unknown][] = [
      ['name', name],
      ['connectionId', connectionId],
      ['continue', cont],
    ];
    for (const [key, value] of optional) {
      if (value === null) delete merged[key];
      else if (value !== undefined) merged[key] = value;
    }
    const next = validated(proPresenterTriggerSchema, merged, 'ProPresenter trigger');
    assertTrigger(next, ctx);
    db.transaction(() => writer.put('propresenter_triggers', next, current))();
    ctx.recorder.summary = `Updated ProPresenter trigger "${triggerLabel(next)}"`;
    return next;
  });

  registry.register(propresenterTriggerDelete, (input, ctx) => {
    const { db, writer } = openShow(ctx);
    const current = getTrigger(db, input.triggerId);
    if (!current) throw BeaconError.notFound('Trigger not found', { triggerId: input.triggerId });
    db.transaction(() => writer.remove('propresenter_triggers', [current]))();
    ctx.recorder.summary = `Deleted ProPresenter trigger "${triggerLabel(current)}"`;
    return { triggerId: current.id, deleted: true as const };
  });

  registry.register(propresenterTriggerReorder, (input, ctx) => {
    const { db, writer } = openShow(ctx);
    const current = listTriggers(db);
    const ids = new Set(input.triggerIds);
    const same =
      ids.size === input.triggerIds.length &&
      ids.size === current.length &&
      current.every((t) => ids.has(t.id));
    if (!same) {
      throw BeaconError.validation('triggerIds must list every trigger of the open show once', [
        { path: ['triggerIds'], message: 'must be a permutation of the existing trigger ids' },
      ]);
    }
    const byId = new Map(current.map((t) => [t.id, t]));
    const reordered = input.triggerIds.map((id, order) => ({
      ...(byId.get(id) as ProPresenterTrigger),
      order,
    }));
    db.transaction(() =>
      writer.putMany(
        'propresenter_triggers',
        reordered.map((after) => ({ after, before: byId.get(after.id) })),
      ),
    )();
    ctx.recorder.summary = 'Reordered ProPresenter triggers';
    return reordered;
  });
}
