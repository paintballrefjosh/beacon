import { z } from 'zod';
import { actorSummarySchema } from '../commands/actor.js';
import { cuelistIdSchema, showIdSchema, venueIdSchema } from '../ids.js';
import { jsonValueSchema, normalizedSchema, timestampSchema } from '../schemas/common.js';

/** RFC 6902 JSON Patch operation. */
const pointer = z.string().regex(/^(\/([^/~]|~[01])*)*$/, 'expected a JSON Pointer (RFC 6901)');

export const jsonPatchOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), path: pointer, value: jsonValueSchema }),
  z.object({ op: z.literal('remove'), path: pointer }),
  z.object({ op: z.literal('replace'), path: pointer, value: jsonValueSchema }),
  z.object({ op: z.literal('move'), from: pointer, path: pointer }),
  z.object({ op: z.literal('copy'), from: pointer, path: pointer }),
  z.object({ op: z.literal('test'), path: pointer, value: jsonValueSchema }),
]);
export type JsonPatchOp = z.infer<typeof jsonPatchOpSchema>;

export const CHANGE_ENTITIES = [
  'show',
  'venue',
  'profile',
  'fixture',
  'plan',
  'group',
  'preset',
  'cuelist',
  'cue',
  'effect',
  'output',
  'layout',
  'user',
  'token',
  'surface',
  'snapshot',
  'settings',
] as const;
export type ChangeEntity = (typeof CHANGE_ENTITIES)[number];

export const CHANGE_OPS = ['create', 'update', 'delete'] as const;

/**
 * Payload of a `show.changes` event (SPEC §9.4, §9.6). Sent for every committed data change so
 * all sessions stay in sync and can toast "Sarah updated Cue 5".
 *
 * `patch` is a JSON Patch (RFC 6902) against the entity's JSON representation:
 *  - `create`: a single `add` op with path `""` whose value is the whole new entity;
 *  - `update`: ops relative to the entity (e.g. `replace /name`);
 *  - `delete`: an empty patch.
 * Clients that cannot apply a patch should refetch the entity by id.
 */
export const showChangeEventSchema = z.object({
  entity: z.enum(CHANGE_ENTITIES),
  op: z.enum(CHANGE_OPS),
  /** Ids of the affected entities (bulk operations list several). */
  ids: z.array(z.string().min(1)).min(1),
  /** Parent context, e.g. the cuelist a cue belongs to. */
  parentId: z.string().optional(),
  showId: showIdSchema.nullable().optional(),
  venueId: venueIdSchema.nullable().optional(),
  patch: z.array(jsonPatchOpSchema),
  actor: actorSummarySchema,
  /** Monotonic per-show revision, so clients can detect missed events. */
  revision: z.number().int().min(0).optional(),
  at: timestampSchema.optional(),
});
export type ShowChangeEvent = z.infer<typeof showChangeEventSchema>;

/** Payload of a `playback` event (throttled playback state). */
export const playbackEventSchema = z.object({
  cuelistId: cuelistIdSchema,
  /** Active cue number, or null when released. */
  activeCue: z.string().nullable(),
  progress: normalizedSchema,
});
export type PlaybackEvent = z.infer<typeof playbackEventSchema>;

/**
 * Known topics: `playback`, `show.changes`, `state:fixtures`, `rdm`, `audit`, `engine.stats`
 * (about 1 Hz engine counters), `engine.events` (engine errors and restarts) and
 * `output:N[-M]` (raw DMX).
 */
export const TOPIC_PATTERN =
  /^(?:playback|show\.changes|state:fixtures|rdm|audit|engine\.stats|engine\.events|output:[1-9]\d*(?:-[1-9]\d*)?)$/;

export const topicSchema = z.string().regex(TOPIC_PATTERN, 'unknown topic');
export type Topic = z.infer<typeof topicSchema>;

export type ParsedTopic =
  | {
      kind:
        | 'playback'
        | 'show.changes'
        | 'state:fixtures'
        | 'rdm'
        | 'audit'
        | 'engine.stats'
        | 'engine.events';
    }
  | { kind: 'output'; from: number; to: number };

/** Parse a topic string; returns null for anything unknown or malformed (e.g. `output:4-1`). */
export function parseTopic(topic: string): ParsedTopic | null {
  if (!TOPIC_PATTERN.test(topic)) return null;
  if (topic.startsWith('output:')) {
    const [a, b] = topic.slice('output:'.length).split('-');
    const from = Number(a);
    const to = b === undefined ? from : Number(b);
    return to >= from ? { kind: 'output', from, to } : null;
  }
  return { kind: topic as Exclude<ParsedTopic['kind'], 'output'> };
}

/**
 * Payload of an `engine.events` event: the engine reported an error (`fatal` when its worker is
 * gone) or finished a watchdog restart.
 */
export const engineEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('error'), message: z.string(), fatal: z.boolean() }),
  z.object({
    type: z.literal('restart'),
    restarts: z.number().int().min(0),
    reason: z.string(),
    downMs: z.number().min(0),
  }),
]);
export type EngineEvent = z.infer<typeof engineEventSchema>;

/** Typed data schema for the topics with a fixed payload. */
export const EVENT_DATA_SCHEMAS = {
  playback: playbackEventSchema,
  'show.changes': showChangeEventSchema,
  'engine.events': engineEventSchema,
} as const;
