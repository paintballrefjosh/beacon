import { z } from 'zod';
import { errorShapeSchema } from '../errors.js';
import { topicSchema } from './events.js';

/** Client-chosen correlation id for a command or subscription request. */
const messageIdSchema = z.string().min(1).max(64);

// ---- client → server --------------------------------------------------------------------

export const subscribeMessageSchema = z.object({
  type: z.literal('subscribe'),
  /** If present, the server answers with a `result` carrying the same id. */
  id: messageIdSchema.optional(),
  topics: z.array(topicSchema).min(1).max(64),
});

export const unsubscribeMessageSchema = z.object({
  type: z.literal('unsubscribe'),
  id: messageIdSchema.optional(),
  topics: z.array(topicSchema).min(1).max(64),
});

export const commandMessageSchema = z.object({
  type: z.literal('command'),
  id: messageIdSchema,
  /** Registry command name, e.g. `cuelist.go`. */
  name: z.string().min(1).max(100),
  input: z.unknown().default({}),
});

export const clientMessageSchema = z.discriminatedUnion('type', [
  subscribeMessageSchema,
  unsubscribeMessageSchema,
  commandMessageSchema,
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ---- server → client --------------------------------------------------------------------

export const resultMessageSchema = z.discriminatedUnion('ok', [
  z.object({
    type: z.literal('result'),
    id: messageIdSchema,
    ok: z.literal(true),
    output: z.unknown().optional(),
  }),
  z.object({
    type: z.literal('result'),
    id: messageIdSchema,
    ok: z.literal(false),
    error: errorShapeSchema,
  }),
]);
export type ResultMessage = z.infer<typeof resultMessageSchema>;

export const eventMessageSchema = z.object({
  type: z.literal('event'),
  topic: z.string().min(1),
  data: z.unknown(),
});
export type EventMessage = z.infer<typeof eventMessageSchema>;

/** A protocol-level error not tied to a command (bad JSON, unknown message type, auth). */
export const errorMessageSchema = z.object({
  type: z.literal('error'),
  id: messageIdSchema.optional(),
  error: errorShapeSchema,
});
export type ErrorMessage = z.infer<typeof errorMessageSchema>;

export const serverMessageSchema = z.union([
  resultMessageSchema,
  eventMessageSchema,
  errorMessageSchema,
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;
