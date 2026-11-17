import { z } from 'zod';
import { tokenIdSchema, userIdSchema } from '../ids.js';
import { permissionSchema, roleSchema } from '../permissions.js';
import { nameSchema, timestampSchema } from './common.js';

/**
 * Public user record. Credentials (PIN/password hash, lockout counters) are server-only and
 * deliberately absent from this schema.
 */
export const userSchema = z.object({
  id: userIdSchema,
  name: nameSchema,
  role: roleSchema,
  disabled: z.boolean().default(false),
  createdAt: timestampSchema,
  lastLoginAt: timestampSchema.optional(),
});
export type User = z.infer<typeof userSchema>;

/**
 * API token metadata. The secret is shown once at creation and stored hashed; it is never part
 * of this schema.
 */
export const apiTokenSchema = z
  .object({
    id: tokenIdSchema,
    name: nameSchema,
    /**
     * The role whose permissions the token gets, or `null` for a token with a custom
     * `permissions` list (matching `Actor.role`). Exactly one of the two is set.
     */
    role: roleSchema.nullable(),
    /** A custom permission set (at least one) used instead of a role. */
    permissions: z.array(permissionSchema).optional(),
    createdBy: userIdSchema,
    createdAt: timestampSchema,
    expiresAt: timestampSchema.optional(),
    lastUsedAt: timestampSchema.optional(),
    revokedAt: timestampSchema.optional(),
  })
  .refine(
    (token) =>
      token.role === null
        ? token.permissions !== undefined && token.permissions.length > 0
        : token.permissions === undefined,
    {
      message: 'A token has either a role or a non-empty custom permissions list, not both',
      path: ['permissions'],
    },
  );
export type ApiToken = z.infer<typeof apiTokenSchema>;
