import { z } from 'zod';
import { layoutIdSchema, userIdSchema } from '../ids.js';
import { roleSchema } from '../permissions.js';
import { jsonValueSchema, nameSchema, timestampSchema } from './common.js';

/** Largest layout payload (serialized JSON) the server accepts. */
export const LAYOUT_MAX_PAYLOAD_BYTES = 512 * 1024;

/** UTF-8 length of a string (core has no `TextEncoder` in its lib set). */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** An opaque JSON layout payload, at most {@link LAYOUT_MAX_PAYLOAD_BYTES} serialized. */
export const layoutPayloadSchema = jsonValueSchema.refine(
  (value) => utf8Length(JSON.stringify(value)) <= LAYOUT_MAX_PAYLOAD_BYTES,
  { message: `layout payload must be at most ${LAYOUT_MAX_PAYLOAD_BYTES / 1024} KB` },
);

/** Name of every user's working ("current") layout. */
export const CURRENT_LAYOUT_NAME = 'Current';

/**
 * A saved UI layout. The server never interprets `payload`: it is the web client's serialized
 * dockview state (and any related UI settings).
 */
export const layoutSchema = z
  .object({
    id: layoutIdSchema,
    name: nameSchema,
    /**
     * `user`: private to `ownerId`. `role`: published default for `role` (needs layout.publish).
     * `shared`: a whole-workspace layout every user can load on any computer (no owner).
     */
    scope: z.enum(['user', 'role', 'shared']),
    ownerId: userIdSchema.nullable().default(null),
    role: roleSchema.optional(),
    /**
     * The user's working layout (at most one per user, scope `user`): what the workspace looked
     * like when they last left it. Named layouts have `current: false`.
     */
    current: z.boolean().default(false),
    /**
     * Which computer a working layout belongs to (an id the browser makes up once and keeps), so
     * two computers signed in as the same user keep their own arrangement. `null`: the working
     * layout of before computers had one (it seeds a computer that has none yet).
     */
    computerId: z.string().min(1).max(64).nullable().default(null),
    /** Opaque JSON payload. */
    payload: layoutPayloadSchema,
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
