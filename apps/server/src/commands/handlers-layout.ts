import {
  BeaconError,
  CURRENT_LAYOUT_NAME,
  hasPermission,
  jsonValueSchema,
  layoutDelete,
  layoutPublish,
  layoutSave,
  layoutUnpublish,
  summarizeActor,
} from '@beacon/core';
import type { Actor, CommandRegistry, JsonValue, Layout } from '@beacon/core';
import type { ChangeInput } from '../events/bus.js';
import type { ServerContext, Services } from '../services.js';

function toJson(value: unknown): JsonValue {
  return jsonValueSchema.parse(JSON.parse(JSON.stringify(value)));
}

/** Admins (anyone who may publish layouts) can see and use every layout. */
export function canManageAllLayouts(actor: Actor): boolean {
  return hasPermission(actor, 'layout.publish');
}

/**
 * Whether `actor` may read `layout`: their own layouts, the published default of their own role,
 * and (with `layout.publish`) everything. Other users' layouts are private.
 */
export function canReadLayout(actor: Actor, layout: Layout): boolean {
  if (canManageAllLayouts(actor)) return true;
  if (layout.scope === 'shared') return true;
  if (layout.scope === 'user') return actor.kind === 'user' && layout.ownerId === actor.id;
  return actor.role !== null && actor.role === layout.role;
}

/** Who receives the change events of `layout`: its owner, or the role it is the default of. */
export function layoutAudience(layout: Layout): (actor: Actor) => boolean {
  if (layout.scope === 'shared') return (actor) => actor.kind === 'user';
  if (layout.scope === 'user') {
    return (actor) => actor.kind === 'user' && actor.id === layout.ownerId;
  }
  return (actor) =>
    canManageAllLayouts(actor) || (actor.role !== null && actor.role === layout.role);
}

function emit(
  ctx: ServerContext,
  layout: Layout,
  op: 'create' | 'update' | 'delete',
  patch: ChangeInput['patch'],
): void {
  // Published (role) layouts count as an edit for Auto-save; a user's own layout does not.
  if (layout.scope === 'role') ctx.countsAsEdit = true;
  ctx.services.changes.emit({
    entity: 'layout',
    op,
    ids: [layout.id],
    patch,
    actor: summarizeActor(ctx.actor),
    audience: layoutAudience(layout),
  });
}

function emitSaved(ctx: ServerContext, layout: Layout, created: boolean): void {
  if (created) {
    emit(ctx, layout, 'create', [{ op: 'add', path: '', value: toJson(layout) }]);
  } else {
    emit(ctx, layout, 'update', [
      { op: 'replace', path: '/name', value: layout.name },
      { op: 'replace', path: '/payload', value: toJson(layout.payload) },
      { op: 'replace', path: '/updatedAt', value: layout.updatedAt },
    ]);
  }
}

/** The signed-in user running a layout command (tokens have no layouts of their own). */
function layoutUser(services: Services, actor: Actor): { id: string; layoutLocked: boolean } {
  if (actor.kind !== 'user') {
    throw BeaconError.forbidden('Only signed-in users have layouts; API tokens cannot save them');
  }
  const user = services.auth.getUser(actor.id);
  return { id: user.id, layoutLocked: user.layoutLocked === true };
}

const LOCKED_MESSAGE = 'An Admin locked your layout, so you cannot change it';

/** Bind the layout commands (SPEC §10.1). Layouts are UI preferences: Show Lock does not apply. */
export function registerLayoutHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(layoutSave, (input, ctx) => {
    const { services, actor } = ctx;
    const { layouts } = services.system;

    // Updating an existing layout: the owner's own, or a role default (layout.publish).
    if (input.layoutId !== undefined) {
      const layout = layouts.require(input.layoutId);
      if (layout.scope === 'role') {
        if (!hasPermission(actor, 'layout.publish')) {
          throw BeaconError.forbidden(
            'Missing permission "layout.publish" to change a role default',
          );
        }
      } else if (layout.scope === 'shared') {
        if (layoutUser(services, actor).layoutLocked) throw BeaconError.forbidden(LOCKED_MESSAGE);
      } else {
        const user = layoutUser(services, actor);
        if (layout.ownerId !== user.id) throw BeaconError.notFound('Layout not found');
        if (user.layoutLocked) throw BeaconError.forbidden(LOCKED_MESSAGE);
        if (layout.current && input.name !== undefined) {
          throw BeaconError.validation('The working layout cannot be renamed');
        }
      }
      const updated = layouts.update(layout.id, { name: input.name, payload: input.payload });
      emitSaved(ctx, updated, false);
      return updated;
    }

    const user = layoutUser(services, actor);
    if (user.layoutLocked) throw BeaconError.forbidden(LOCKED_MESSAGE);
    const payload = input.payload as JsonValue;

    if (input.shared) {
      const created = layouts.createShared({ name: input.name as string, payload });
      emitSaved(ctx, created, true);
      return created;
    }

    if (input.current) {
      const computerId = input.computerId ?? null;
      const existing = layouts.currentOf(user.id, computerId);
      if (existing) {
        const updated = layouts.update(existing.id, { payload });
        emitSaved(ctx, updated, false);
        return updated;
      }
      const created = layouts.createUserLayout({
        ownerId: user.id,
        name: CURRENT_LAYOUT_NAME,
        payload,
        current: true,
        computerId,
      });
      emitSaved(ctx, created, true);
      return created;
    }

    const created = layouts.createUserLayout({
      ownerId: user.id,
      name: input.name as string,
      payload,
      current: false,
    });
    emitSaved(ctx, created, true);
    return created;
  });

  registry.register(layoutDelete, (input, ctx) => {
    const { services, actor } = ctx;
    const layout = services.system.layouts.require(input.layoutId);
    if (layout.scope === 'role') {
      if (!hasPermission(actor, 'layout.publish')) {
        throw BeaconError.forbidden('Missing permission "layout.publish" to delete a role default');
      }
    } else if (layout.scope === 'shared') {
      if (layoutUser(services, actor).layoutLocked) throw BeaconError.forbidden(LOCKED_MESSAGE);
    } else {
      const user = layoutUser(services, actor);
      if (layout.ownerId !== user.id) throw BeaconError.notFound('Layout not found');
      if (user.layoutLocked) throw BeaconError.forbidden(LOCKED_MESSAGE);
    }
    services.system.layouts.delete(layout.id);
    emit(ctx, layout, 'delete', []);
    return { layoutId: layout.id, deleted: true as const };
  });

  registry.register(layoutPublish, (input, ctx) => {
    const { services, actor } = ctx;
    const source = services.system.layouts.get(input.layoutId);
    // Layouts the caller cannot read do not exist as far as they are concerned.
    if (!source || !canReadLayout(actor, source)) throw BeaconError.notFound('Layout not found');
    const { layout, created } = services.system.layouts.publish(
      input.role,
      input.name ?? source.name,
      source.payload,
    );
    emitSaved(ctx, layout, created);
    return layout;
  });

  registry.register(layoutUnpublish, (input, ctx) => {
    const existing = ctx.services.system.layouts.roleDefault(input.role);
    if (!existing) return { role: input.role, removed: false };
    ctx.services.system.layouts.delete(existing.id);
    emit(ctx, existing, 'delete', []);
    return { role: input.role, removed: true };
  });
}
