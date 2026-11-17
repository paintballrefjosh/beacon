import { z } from 'zod';
import { layoutIdSchema, userIdSchema } from '../ids.js';
import { roleSchema } from '../permissions.js';
import { jsonValueSchema, nameSchema, timestampSchema } from './common.js';

/**
 * A saved UI layout. The server never interprets `payload`: it is the web client's serialized
 * dockview state (and any related UI settings).
 */
export const layoutSchema = z
  .object({
    id: layoutIdSchema,
    name: nameSchema,
    /** `user`: private to `ownerId`. `role`: published default for `role` (needs layout.publish). */
    scope: z.enum(['user', 'role']),
    ownerId: userIdSchema.nullable().default(null),
    role: roleSchema.optional(),
    /** Opaque JSON payload. */
    payload: jsonValueSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .superRefine((layout, ctx) => {
    if (layout.scope === 'role' && !layout.role) {
      ctx.addIssue({
        code: 'custom',
        path: ['role'],
        message: 'role is required for role layouts',
      });
    }
    if (layout.scope === 'user' && !layout.ownerId) {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerId'],
        message: 'ownerId is required for user layouts',
      });
    }
  });
export type Layout = z.infer<typeof layoutSchema>;
