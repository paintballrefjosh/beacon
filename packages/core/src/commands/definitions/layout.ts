import { z } from 'zod';
import { defineCommand } from '../define.js';
import { layoutIdSchema } from '../../ids.js';
import { roleSchema } from '../../permissions.js';
import { nameSchema } from '../../schemas/common.js';
import { layoutPayloadSchema, layoutSchema } from '../../schemas/layout.js';

// Workspace layouts (SPEC §10.1). A layout is an opaque JSON payload (the web client's dockview
// state). They are UI preferences, not show data or live output, so Show Lock never blocks them.

const layout = {
  category: 'layout',
  undoable: false,
  /** Personal UI workspace preferences: not for MCP clients. */
  mcp: false,
} as const;

/** The fields of `layout.save` before cross-field validation (REST bodies reuse them). */
export const layoutSaveShape = {
  /** Update this layout. Omit to create a new one (or, with `current`, upsert the working one). */
  layoutId: layoutIdSchema.optional(),
  /** The layout's name (unique per user, case-insensitive). Required to create a named layout. */
  name: nameSchema.optional(),
  /**
   * Save the caller's working ("current") layout: it is created on first use and replaced
   * afterwards. Do not combine with `layoutId` or `name`.
   */
  current: z.boolean().optional(),
  /** With `current`: the computer this working layout is for (one per user and computer). */
  computerId: z.string().min(1).max(64).optional(),
  /**
   * Create a shared layout (needs `name` + `payload`): a whole-workspace layout every user can
   * load. Updating one is `layoutId` like any other layout.
   */
  shared: z.boolean().optional(),
  /** The layout JSON, at most 512 KB. */
  payload: layoutPayloadSchema.optional(),
};

type SaveShape = {
  layoutId?: unknown;
  name?: unknown;
  current?: boolean | undefined;
  computerId?: string | undefined;
  shared?: boolean | undefined;
  payload?: unknown;
};

/** Cross-field rules of `layout.save`; returns an error message, or `null` when valid. */
export function layoutSaveProblem(v: SaveShape): string | null {
  if (v.current && v.shared) return 'a layout is either the working layout or a shared one';
  if (v.current) {
    if (v.layoutId !== undefined || v.name !== undefined) {
      return 'the working layout is saved without layoutId or name';
    }
    return v.payload === undefined ? 'payload is required' : null;
  }
  if (v.computerId !== undefined) return 'computerId goes with the working layout (current)';
  if (v.shared && v.layoutId !== undefined) return 'a shared layout is updated by layoutId alone';
  if (v.layoutId !== undefined) {
    return v.name === undefined && v.payload === undefined
      ? 'give a name and/or a payload to change'
      : null;
  }
  return v.name === undefined || v.payload === undefined
    ? 'name and payload are required to create a layout'
    : null;
}

export const layoutSave = defineCommand({
  ...layout,
  name: 'layout.save',
  title: 'Save layout',
  description:
    "Create or update one of the caller's own named layouts (`name` + `payload`, or `layoutId` " +
    "to update), save the caller's working layout (`current: true`, with the `computerId` it is " +
    'for), or create a shared whole-workspace layout (`shared: true`, `name` + `payload`; update ' +
    "or rename one with its `layoutId`). Updating a published role default needs `layout.publish`. Fails (FORBIDDEN) when an Admin locked the user's layout. " +
    'Only signed-in users have layouts; API tokens cannot save them.',
  permission: 'layout.edit',
  input: z.object(layoutSaveShape).superRefine((v, ctx) => {
    const problem = layoutSaveProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [] });
  }),
  output: layoutSchema,
});

export const layoutDelete = defineCommand({
  ...layout,
  name: 'layout.delete',
  title: 'Delete layout',
  description:
    "Delete one of the caller's own layouts, a shared layout (any user with `layout.edit`) or, " +
    "with `layout.publish`, a published role default. Fails (FORBIDDEN) when an Admin locked the user's layout.",
  permission: 'layout.edit',
  input: z.object({ layoutId: layoutIdSchema }),
  output: z.object({ layoutId: layoutIdSchema, deleted: z.literal(true) }),
});

export const layoutPublish = defineCommand({
  ...layout,
  name: 'layout.publish',
  title: 'Publish layout',
  description:
    "Publish a copy of a layout as the default layout of a role (replacing the role's current " +
    'default). Users of that role who have no layout of their own, and users with a locked ' +
    'layout, get it. The source must be one the caller can read (their own; Admins can read all).',
  permission: 'layout.publish',
  input: z.object({
    layoutId: layoutIdSchema,
    role: roleSchema,
    /** Name of the published layout. Default: the source layout's name. */
    name: nameSchema.optional(),
  }),
  output: layoutSchema,
});

export const layoutUnpublish = defineCommand({
  ...layout,
  name: 'layout.unpublish',
  title: 'Unpublish layout',
  description: "Remove a role's published default layout. `removed` is false if it had none.",
  permission: 'layout.publish',
  input: z.object({ role: roleSchema }),
  output: z.object({ role: roleSchema, removed: z.boolean() }),
});

export const layoutCommands = [layoutSave, layoutDelete, layoutPublish, layoutUnpublish] as const;
