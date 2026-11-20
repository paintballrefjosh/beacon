import {
  BeaconError,
  bindingApplyTemplate,
  bindingCreate,
  bindingDelete,
  bindingSchema,
  bindingUpdate,
  newId,
  surfaceCancelLearn,
  surfaceCreate,
  surfaceDelete,
  surfaceLearn,
  surfaceSchema,
  surfaceUpdate,
} from '@beacon/core';
import type { Binding, BindingId, CommandRegistry, Surface, SurfaceId } from '@beacon/core';
import { expandTemplatePreset, getTemplate } from '@beacon/surfaces';
import type { ServerContext } from '../services.js';
import { EntityWriter } from '../undo/doc-tables.js';
import { SYSTEM_SCOPE_ID } from '../undo/recorder.js';

/** A writer for the machine-level surface tables; call inside `db.transaction`. */
function writerFor(ctx: ServerContext): EntityWriter {
  return new EntityWriter(ctx.recorder, 'system', SYSTEM_SCOPE_ID, ctx.services.system.db);
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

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

function assertSurfaceShape(surface: Omit<Surface, 'id'>): void {
  if (
    surface.kind === 'osc' &&
    (surface.mscDeviceId !== undefined || surface.clockIn || surface.mtcIn)
  ) {
    throw BeaconError.validation('MSC, MIDI clock and MTC input only apply to MIDI surfaces');
  }
  if (surface.templateId !== undefined && !getTemplate(surface.templateId)) {
    throw BeaconError.validation(`Unknown surface template "${surface.templateId}"`, [
      { path: ['templateId'], message: 'unknown template' },
    ]);
  }
}

/** One UDP port can only be listened on by one OSC surface. */
function assertOscPortFree(
  ctx: ServerContext,
  surface: Omit<Surface, 'id'>,
  selfId?: string,
): void {
  if (surface.kind !== 'osc' || !surface.osc) return;
  const port = surface.osc.listenPort;
  const clash = ctx.services.system.surfaces
    .list()
    .find((s) => s.id !== selfId && s.kind === 'osc' && s.osc?.listenPort === port);
  if (clash) {
    throw BeaconError.conflict(`UDP port ${port} is already used by the surface "${clash.name}"`, {
      surfaceId: clash.id,
    });
  }
}

/** Bind the control surface commands (`surface.*`, `binding.*`; SPEC §12.1). */
export function registerSurfaceHandlers(registry: CommandRegistry<ServerContext>): void {
  const assertCommand = (name: string, what: string): void => {
    if (!registry.has(name)) {
      throw BeaconError.validation(`${what} "${name}" is not a known command`, [
        { path: ['command'], message: 'unknown command' },
      ]);
    }
  };
  const assertBindingCommands = (binding: Omit<Binding, 'id'>): void => {
    assertCommand(binding.command, 'command');
    if (binding.options?.offCommand) assertCommand(binding.options.offCommand, 'offCommand');
  };

  registry.register(surfaceCreate, (input, ctx) => {
    assertSurfaceShape(input);
    assertOscPortFree(ctx, input);
    const surface: Surface = validated(
      surfaceSchema,
      { id: newId<SurfaceId>(), ...input },
      'surface',
    );
    const writer = writerFor(ctx);
    ctx.services.system.db.transaction(() => writer.put('surfaces', surface, null))();
    ctx.recorder.summary = `Added surface "${surface.name}"`;
    return surface;
  });

  registry.register(surfaceUpdate, (input, ctx) => {
    const current = ctx.services.system.surfaces.require(input.surfaceId);
    const { surfaceId: _id, templateId, mscDeviceId, ...rest } = input;
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(rest)) if (value !== undefined) merged[key] = value;
    if (templateId === null) delete merged['templateId'];
    else if (templateId !== undefined) merged['templateId'] = templateId;
    if (mscDeviceId === null) delete merged['mscDeviceId'];
    else if (mscDeviceId !== undefined) merged['mscDeviceId'] = mscDeviceId;
    const next: Surface = validated(surfaceSchema, merged, 'surface');
    assertSurfaceShape(next);
    assertOscPortFree(ctx, next, next.id);
    const writer = writerFor(ctx);
    ctx.services.system.db.transaction(() => writer.put('surfaces', next, current))();
    ctx.recorder.summary = `Updated surface "${next.name}"`;
    return next;
  });

  registry.register(surfaceDelete, (input, ctx) => {
    const surface = ctx.services.system.surfaces.require(input.surfaceId);
    const bindings = ctx.services.system.surfaces.bindingsOf(surface.id);
    const writer = writerFor(ctx);
    ctx.services.system.db.transaction(() => {
      writer.remove('bindings', bindings);
      writer.remove('surfaces', [surface]);
    })();
    ctx.recorder.summary = `Deleted surface "${surface.name}" with ${plural(bindings.length, 'binding')}`;
    return { surfaceId: surface.id, deleted: true as const, deletedBindings: bindings.length };
  });

  registry.register(bindingCreate, (input, ctx) => {
    ctx.services.system.surfaces.require(input.surfaceId);
    assertBindingCommands(input);
    const binding: Binding = validated(
      bindingSchema,
      { id: newId<BindingId>(), ...input },
      'binding',
    );
    const writer = writerFor(ctx);
    ctx.services.system.db.transaction(() => writer.put('bindings', binding, null))();
    ctx.recorder.summary = `Added binding for ${binding.command}`;
    return binding;
  });

  registry.register(bindingUpdate, (input, ctx) => {
    const current = ctx.services.system.surfaces.requireBinding(input.bindingId);
    const { bindingId: _id, options, feedback, ...rest } = input;
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(rest)) if (value !== undefined) merged[key] = value;
    if (options === null) delete merged['options'];
    else if (options !== undefined) merged['options'] = options;
    if (feedback === null) delete merged['feedback'];
    else if (feedback !== undefined) merged['feedback'] = feedback;
    const next: Binding = validated(bindingSchema, merged, 'binding');
    assertBindingCommands(next);
    const writer = writerFor(ctx);
    ctx.services.system.db.transaction(() => writer.put('bindings', next, current))();
    ctx.recorder.summary = `Updated binding for ${next.command}`;
    return next;
  });

  registry.register(bindingDelete, (input, ctx) => {
    const binding = ctx.services.system.surfaces.requireBinding(input.bindingId);
    const writer = writerFor(ctx);
    ctx.services.system.db.transaction(() => writer.remove('bindings', [binding]))();
    ctx.recorder.summary = `Deleted binding for ${binding.command}`;
    return { bindingId: binding.id, deleted: true as const };
  });

  registry.register(bindingApplyTemplate, (input, ctx) => {
    const { system } = ctx.services;
    const surface = system.surfaces.require(input.surfaceId);
    const template = getTemplate(input.templateId);
    if (!template) {
      throw BeaconError.validation(`Unknown surface template "${input.templateId}"`, [
        { path: ['templateId'], message: 'unknown template' },
      ]);
    }
    let drafts;
    try {
      drafts = expandTemplatePreset(template, {
        presetId: input.presetId,
        options: input.options,
        surfaceId: surface.id,
      });
    } catch (error) {
      throw BeaconError.validation(error instanceof Error ? error.message : String(error), [
        { path: ['presetId'], message: 'the preset cannot be applied' },
      ]);
    }
    const bindings = drafts.map((draft) =>
      validated(bindingSchema, { id: newId<BindingId>(), ...draft }, 'binding'),
    );
    for (const binding of bindings) assertBindingCommands(binding);
    const writer = writerFor(ctx);
    system.db.transaction(() => {
      if (input.replace) writer.remove('bindings', system.surfaces.bindingsOf(surface.id));
      writer.putMany(
        'bindings',
        bindings.map((after) => ({ after, before: null })),
      );
      if (surface.templateId !== template.id) {
        const withTemplate: Surface = { ...surface, templateId: template.id };
        writer.put('surfaces', withTemplate, surface);
      }
    })();
    ctx.recorder.summary = `Applied template "${template.name}" to "${surface.name}" (${plural(bindings.length, 'binding')})`;
    return { surfaceId: surface.id, bindings };
  });

  registry.register(surfaceLearn, (input, ctx) => {
    ctx.services.system.surfaces.require(input.surfaceId);
    assertCommand(input.target.command, 'command');
    ctx.services.surfaces.arm(input.surfaceId, input.target, ctx.actor);
    return { surfaceId: input.surfaceId, armed: true as const };
  });

  registry.register(surfaceCancelLearn, (input, ctx) => {
    ctx.services.system.surfaces.require(input.surfaceId);
    const wasArmed = ctx.services.surfaces.cancelLearn(input.surfaceId);
    return { surfaceId: input.surfaceId, armed: false as const, wasArmed };
  });
}
