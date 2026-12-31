import { z } from 'zod';
import { actorSummarySchema } from '../commands/actor.js';
import { cuelistIdSchema, cueIdSchema, showIdSchema, venueIdSchema } from '../ids.js';
import { jsonValueSchema, normalizedSchema, timestampSchema } from '../schemas/common.js';
import { artnetSnapshotSchema } from '../schemas/artnet-devices.js';
import { proPresenterEventPayloadSchema } from '../schemas/propresenter.js';
import { surfaceEventSchema } from '../schemas/surface.js';
import { timecodeEventSchema } from '../schemas/timecode.js';
import { fixtureStateEventSchema, programmerEventSchema, tempoStateSchema } from './state.js';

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
  'roomObject',
  'scene',
  'group',
  'limitRule',
  'masterLimit',
  'complianceAccepted',
  'preset',
  'presetCategory',
  'cuelist',
  'cue',
  'effect',
  'output',
  'artnetOverride',
  'artnetMapped',
  'artnetAlias',
  'layout',
  'user',
  'token',
  'surface',
  'propresenter',
  'propresenterTrigger',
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

/**
 * Payload of a `playback` event: the state of ONE cuelist, sent when it changes (every
 * transition, and at most ~10 Hz while a fade or a pending trigger moves). The extra fields
 * (cue id/name, next cue, master, ...) are always present on events from this server.
 */
export const playbackEventSchema = z.object({
  cuelistId: cuelistIdSchema,
  /** Active cue number, or null when released. */
  activeCue: z.string().nullable(),
  progress: normalizedSchema,
  activeCueId: cueIdSchema.nullable().optional(),
  activeCueName: z.string().nullable().optional(),
  nextCue: z.string().nullable().optional(),
  master: normalizedSchema.optional(),
  releasing: z.boolean().optional(),
  /** Fades and follow/wait timers are frozen (Pause). */
  paused: z.boolean().optional(),
  /** The cue visually fading out (a Back's left cue, or the released cue), see the state. */
  leavingCueId: cueIdSchema.nullable().optional(),
  leavingFrom: normalizedSchema.optional(),
  pendingTriggerSec: z.number().min(0).nullable().optional(),
  /** `PlaybackProgram.version` this state belongs to. */
  programVersion: z.number().int().min(0).optional(),
});
export type PlaybackEvent = z.infer<typeof playbackEventSchema>;

/**
 * A `playback` topic event that is not about a cuelist: the Grand Master / blackout changed.
 * It is also sent once right after subscribing (together with one cuelist event per cuelist).
 * Tell it apart from a cuelist event by `type: 'masters'` (cuelist events have `cuelistId`).
 */
export const mastersEventSchema = z.object({
  type: z.literal('masters'),
  grandMaster: normalizedSchema,
  blackout: z.boolean(),
});
export type MastersEvent = z.infer<typeof mastersEventSchema>;

/**
 * A `playback` topic event carrying the global tempo: sent when the tempo changes and at most
 * 10 Hz while the engine reports (every cuelist report carries the beat position), and once
 * right after subscribing. Tell it apart by `type: 'tempo'`.
 */
export const tempoEventSchema = z.object({
  type: z.literal('tempo'),
  tempo: tempoStateSchema,
});
export type TempoEvent = z.infer<typeof tempoEventSchema>;

/** Everything the `playback` topic can carry. */
export const playbackTopicEventSchema = z.union([
  tempoEventSchema,
  mastersEventSchema,
  playbackEventSchema,
]);
export type PlaybackTopicEvent = z.infer<typeof playbackTopicEventSchema>;

/**
 * Known topics: `playback`, `show.changes`, `state:fixtures`, `programmer` (the subscriber's
 * own programmer buffer), `rdm`, `audit`, `engine.stats` (about 1 Hz engine counters),
 * `engine.events` (engine errors and restarts), `cue.events` (cue started / completed /
 * released notifications), `surfaces` (control surface status, MIDI learn results and the input
 * activity monitor; see `surfaceEventSchema`), `propresenter` (ProPresenter connection status,
 * slide changes and fired triggers; see `proPresenterEventPayloadSchema`), `timecode` (timecode
 * source status; see `timecodeEventSchema`), `artnet` (the Art-Net device list, a full
 * `artnetSnapshotSchema` each time), `limits` (what a limit did to the subscriber's own changes;
 * see `limitNoticeSchema`), `apps` (connected apps; see `appsEventSchema`), `macros` (macros the
 * subscribing app has to run; see `macroRunSchema`), `app.changed` (the subscribing app's own
 * direction; see `appChangedEventSchema`), `cuelists.changed` (what a list of cues to choose from
 * shows; see `cuelistsChangedEventSchema`) and `output:N[-M]` (raw DMX).
 */
export const TOPIC_PATTERN =
  /^(?:playback|show\.changes|state:fixtures|programmer|rdm|audit|engine\.stats|engine\.events|cue\.events|surfaces|propresenter|timecode|artnet|limits|apps|macros|app\.changed|cuelists\.changed|output:[1-9]\d*(?:-[1-9]\d*)?)$/;

export const topicSchema = z.string().regex(TOPIC_PATTERN, 'unknown topic');
export type Topic = z.infer<typeof topicSchema>;

export type ParsedTopic =
  | {
      kind:
        | 'playback'
        | 'show.changes'
        | 'state:fixtures'
        | 'programmer'
        | 'rdm'
        | 'audit'
        | 'engine.stats'
        | 'engine.events'
        | 'cue.events'
        | 'surfaces'
        | 'propresenter'
        | 'timecode'
        | 'artnet'
        | 'limits'
        | 'apps'
        | 'macros'
        | 'app.changed'
        | 'cuelists.changed';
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

/**
 * Payload of a `cue.events` event: a cue started, finished its transition, or was released
 * (SPEC §9.4). Carries the cue's number and name; `at` is epoch milliseconds. `by` is whose
 * command caused it (a program that also plays cues skips its own), null when it happened by
 * itself: a follow, a link, auto play.
 */
export const cueEventSchema = z.object({
  kind: z.enum(['started', 'completed', 'released']),
  cuelistId: cuelistIdSchema,
  cueId: cueIdSchema,
  cueNumber: z.string().nullable(),
  cueName: z.string().nullable(),
  at: z.number(),
  by: actorSummarySchema.nullable(),
  /** The cue was started by Back or by going straight to it, not by GO, a follow or timecode. */
  direct: z.boolean(),
});
export type CueEvent = z.infer<typeof cueEventSchema>;

/**
 * Payload of a `cuelists.changed` event: a list of cues to choose from is out of date. Sent when
 * cuelists or cues of the open show are made, deleted, renamed or renumbered, when a cue's macros
 * change, and when another show opens; not when only the lights of a cue change.
 */
export const cuelistsChangedEventSchema = z.object({
  /** The open show; null when none is. */
  showId: showIdSchema.nullable(),
  /** The cuelists to read again (one may be gone); null: all of them. */
  cuelistIds: z.array(z.string()).nullable(),
});
export type CuelistsChangedEvent = z.infer<typeof cuelistsChangedEventSchema>;

/** Typed data schema for the topics with a fixed payload. */
export const EVENT_DATA_SCHEMAS = {
  playback: playbackEventSchema,
  'show.changes': showChangeEventSchema,
  'engine.events': engineEventSchema,
  'cue.events': cueEventSchema,
  'cuelists.changed': cuelistsChangedEventSchema,
  surfaces: surfaceEventSchema,
  propresenter: proPresenterEventPayloadSchema,
  timecode: timecodeEventSchema,
  artnet: artnetSnapshotSchema,
  'state:fixtures': fixtureStateEventSchema,
  programmer: programmerEventSchema,
} as const;
