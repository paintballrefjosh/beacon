import { z } from 'zod';
import { idSchema } from '../ids.js';
import type { Id } from '../ids.js';
import { nameSchema } from './common.js';
import { bindingArgsSchema, bindingShape } from './surface.js';

// ProPresenter integration (SPEC §12.2): Beacon follows the active presentation and slide of one
// or more ProPresenter 7 machines (its network API) and runs registry commands when they change.
//
// CONNECTIONS are machine-level configuration (they describe a ProPresenter machine on THIS
// network), so they live in the system database next to control surfaces. TRIGGERS map
// presentations and slides to this show's cuelists, so they live in the SHOW database and travel
// with it (backups, snapshots, export). A trigger refers to cuelists by NUMBER, like control
// surface bindings: `args.cuelistNumber` is resolved against the open show right before the
// command runs.

export type ProPresenterConnectionId = Id<'ProPresenterConnection'>;
export type ProPresenterTriggerId = Id<'ProPresenterTrigger'>;
export const proPresenterConnectionIdSchema = idSchema('ProPresenterConnection');
export const proPresenterTriggerIdSchema = idSchema('ProPresenterTrigger');

// ---- connections ------------------------------------------------------------------------

/** A hostname or IP address (no scheme, port or path). IPv6 literals may be bracketed. */
export const proPresenterHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^\s/?#@]+$/, 'expected a hostname or IP address without scheme, port or path');

export const proPresenterConnectionShape = {
  name: nameSchema,
  host: proPresenterHostSchema,
  /** The port set in ProPresenter > Settings > Network (for example 50001). */
  port: z.number().int().min(1).max(65535),
  enabled: z.boolean().default(true),
  /**
   * If the streaming endpoint (`POST /v1/status/updates`) is unavailable, poll
   * `GET /v1/presentation/slide_index` (4 Hz) instead of failing.
   */
  pollFallback: z.boolean().default(true),
  /**
   * Evaluate the triggers once for the state found when (re)connecting. Default off: the
   * initial state is only remembered, so connecting mid-service never fires a cue.
   */
  fireOnConnect: z.boolean().default(false),
} as const;

export const proPresenterConnectionDraftSchema = z.object(proPresenterConnectionShape);
export type ProPresenterConnectionDraft = z.infer<typeof proPresenterConnectionDraftSchema>;

export const proPresenterConnectionSchema = z.object({
  id: proPresenterConnectionIdSchema,
  ...proPresenterConnectionShape,
});
export type ProPresenterConnection = z.infer<typeof proPresenterConnectionSchema>;

// ---- triggers ---------------------------------------------------------------------------

export const PROPRESENTER_EVENTS = ['slide', 'presentation'] as const;
export const proPresenterEventSchema = z.enum(PROPRESENTER_EVENTS);
export type ProPresenterEvent = z.infer<typeof proPresenterEventSchema>;

const matchText = z.string().trim().min(1).max(300);

/**
 * Which presentation a trigger applies to. All given fields must match (AND). Name and text
 * comparisons ignore case and surrounding whitespace.
 */
export const proPresenterPresentationMatchSchema = z.object({
  /** The presentation's uuid (exact). */
  uuid: z.string().trim().min(1).max(200).optional(),
  nameEquals: matchText.optional(),
  nameContains: matchText.optional(),
});
export type ProPresenterPresentationMatch = z.infer<typeof proPresenterPresentationMatchSchema>;

/** Which slide a trigger applies to (event `slide` only). All given fields must match (AND). */
export const proPresenterSlideMatchSchema = z.object({
  /** 0-based position of the slide in the presentation (across all slide groups). */
  index: z.number().int().min(0).max(100_000).optional(),
  /** The slide's label (as set in ProPresenter). */
  labelEquals: matchText.optional(),
  /** The name of the slide group the slide belongs to (Verse 1, Chorus, ...). */
  groupEquals: matchText.optional(),
  /** The slide's text contains this. */
  textContains: matchText.optional(),
});
export type ProPresenterSlideMatch = z.infer<typeof proPresenterSlideMatchSchema>;

export const proPresenterMatchSchema = z.object({
  /**
   * `slide`: the current slide changed (including the first slide of a newly selected
   * presentation). `presentation`: a different presentation became active.
   */
  event: proPresenterEventSchema,
  presentation: proPresenterPresentationMatchSchema.optional(),
  slide: proPresenterSlideMatchSchema.optional(),
});
export type ProPresenterMatch = z.infer<typeof proPresenterMatchSchema>;

const cuelistNumberSchema = z.number().int().min(1).max(999_999);

/**
 * What a matching trigger does:
 * - `command`: run a registry command. `args` is plain JSON; put `cuelistNumber` in it in place
 *   of `cuelistId`. The command runs as a control-surface actor, so only what surfaces may do
 *   works (playback commands); edits are refused.
 * - `goCueByIndex`: slide index N jumps cuelist `cuelistNumber` to the cue whose NUMBER is
 *   `N + offset` (`offset` default 0). Slide indexes are 0-based, so `offset: 1` makes the first
 *   slide fire cue 1, the second slide cue 2, and so on. Event `slide` only. A missing cue
 *   fires nothing.
 */
export const proPresenterActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('command'), command: bindingShape.command, args: bindingArgsSchema }),
  z.object({
    kind: z.literal('goCueByIndex'),
    cuelistNumber: cuelistNumberSchema,
    offset: z.number().int().min(-1000).max(1000).optional(),
  }),
]);
export type ProPresenterAction = z.infer<typeof proPresenterActionSchema>;

function triggerProblem(v: {
  match: ProPresenterMatch;
  action: ProPresenterAction;
}): { path: string[]; message: string } | null {
  if (v.match.event === 'presentation' && v.match.slide !== undefined) {
    return { path: ['match', 'slide'], message: 'slide matching needs the event "slide"' };
  }
  if (v.action.kind === 'goCueByIndex' && v.match.event !== 'slide') {
    return { path: ['action'], message: 'goCueByIndex needs the event "slide"' };
  }
  return null;
}

/** A trigger without its id and order: the fields `propresenterTrigger.create` accepts. */
export const proPresenterTriggerShape = {
  /** A label for the rule list. */
  name: nameSchema.optional(),
  /** Only events of this connection; omitted = any connection. */
  connectionId: proPresenterConnectionIdSchema.optional(),
  match: proPresenterMatchSchema,
  action: proPresenterActionSchema,
  enabled: z.boolean().default(true),
  /**
   * Rules run in `order`; the first matching rule wins and ends the evaluation, unless it has
   * `continue: true`, which lets the rules after it match as well.
   */
  continue: z.boolean().optional(),
} as const;

export const proPresenterTriggerDraftSchema = z
  .object({ ...proPresenterTriggerShape, order: z.number().int().min(0).optional() })
  .superRefine((v, ctx) => {
    const problem = triggerProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', ...problem });
  });
export type ProPresenterTriggerDraft = z.infer<typeof proPresenterTriggerDraftSchema>;

export const proPresenterTriggerSchema = z
  .object({
    id: proPresenterTriggerIdSchema,
    ...proPresenterTriggerShape,
    /** Evaluation order, ascending. */
    order: z.number().int().min(0),
  })
  .superRefine((v, ctx) => {
    const problem = triggerProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', ...problem });
  });
export type ProPresenterTrigger = z.infer<typeof proPresenterTriggerSchema>;

// ---- API read models --------------------------------------------------------------------

export const proPresenterPresentationRefSchema = z.object({
  uuid: z.string().min(1),
  name: z.string(),
});
export type ProPresenterPresentationRef = z.infer<typeof proPresenterPresentationRefSchema>;

export const PROPRESENTER_STATES = ['connected', 'connecting', 'error', 'disabled'] as const;

/** Live state of a connection (`GET /integrations/propresenter`, the `propresenter` topic). */
export const proPresenterStatusSchema = z.object({
  /** `disabled`: the connection exists but `enabled` is false. */
  state: z.enum(PROPRESENTER_STATES),
  /** How slide changes arrive: the update stream or polling (known once connected). */
  mode: z.enum(['stream', 'poll']).optional(),
  /** Why it is not connected, or the last failure while it retries. */
  error: z.string().optional(),
  /** ProPresenter's version, as reported by `GET /version`. */
  version: z.string().optional(),
  /** The active presentation, if any. */
  presentation: proPresenterPresentationRefSchema.optional(),
  /** 0-based index of the current slide in that presentation. */
  slideIndex: z.number().int().min(0).optional(),
  /** When the last slide or presentation change arrived (ISO), or null if none yet. */
  lastEventAt: z.string().nullable(),
});
export type ProPresenterStatus = z.infer<typeof proPresenterStatusSchema>;

export const proPresenterConnectionViewSchema = z.object({
  id: proPresenterConnectionIdSchema,
  ...proPresenterConnectionShape,
  status: proPresenterStatusSchema,
});
export type ProPresenterConnectionView = z.infer<typeof proPresenterConnectionViewSchema>;

/** One slide of a presentation, for building rules by picking. */
export const proPresenterSlideSchema = z.object({
  /** 0-based, across all groups (what `match.slide.index` and the slide index events use). */
  index: z.number().int().min(0),
  label: z.string(),
  group: z.string(),
  text: z.string(),
});
export type ProPresenterSlide = z.infer<typeof proPresenterSlideSchema>;

/** `GET /integrations/propresenter/{id}/presentation` */
export const proPresenterPresentationViewSchema = z.object({
  presentation: proPresenterPresentationRefSchema,
  /** The current slide index, or null if none is selected. */
  slideIndex: z.number().int().min(0).nullable(),
  slides: z.array(proPresenterSlideSchema),
});
export type ProPresenterPresentationView = z.infer<typeof proPresenterPresentationViewSchema>;

/** Payload of an event on the `propresenter` WebSocket topic. */
export const proPresenterEventPayloadSchema = z.discriminatedUnion('type', [
  /** Connection state, version, presentation or last-event time changed (also sent on subscribe). */
  z.object({
    type: z.literal('status'),
    connectionId: proPresenterConnectionIdSchema,
    ...proPresenterStatusSchema.shape,
  }),
  /** The current slide changed (also for the first slide of a new presentation). */
  z.object({
    type: z.literal('slide'),
    connectionId: proPresenterConnectionIdSchema,
    presentation: proPresenterPresentationRefSchema,
    slideIndex: z.number().int().min(0),
    /** Label, group and text of the slide, when the presentation's slides could be read. */
    slide: proPresenterSlideSchema.omit({ index: true }).optional(),
  }),
  /** A trigger matched and its command ran (or failed: `ok: false` with the error code). */
  z.object({
    type: z.literal('fired'),
    connectionId: proPresenterConnectionIdSchema,
    triggerId: proPresenterTriggerIdSchema,
    /** The registry command that was run (`cuelist.jump` for `goCueByIndex`). */
    command: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
  }),
]);
export type ProPresenterEventPayload = z.infer<typeof proPresenterEventPayloadSchema>;
