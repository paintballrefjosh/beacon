import {
  BeaconError,
  jsonValueSchema,
  showSchema,
  snapshotRestore,
  snapshotSchema,
  summarizeActor,
  venueSchema,
} from '@beacon/core';
import type { CommandMiddleware, JsonValue, ShowId, VenueId } from '@beacon/core';
import type { ChangeInput } from '../events/bus.js';
import { recordAudit } from './audit.js';
import type { ServerContext } from '../services.js';
import { eventsFromChanges } from '../undo/middleware.js';
import { TokenBucketLimiter } from './rate-limit.js';
import type { RateLimitOptions } from './rate-limit.js';

/** Audit log (SPEC §11.4): every call is recorded, including those rejected by a gate. */
export function auditMiddleware(): CommandMiddleware<ServerContext> {
  return {
    name: 'audit',
    after(call, outcome) {
      const { services, actor } = call.ctx;
      recordAudit(services, {
        actor: summarizeActor(actor),
        command: call.def.name,
        showId: call.ctx.showId ?? null,
        input: call.rawInput,
        ok: outcome.ok,
        errorCode: outcome.ok ? undefined : outcome.error.code,
        undoable: call.def.undoable,
        durationMs: services.now() - call.startedAt,
      });
    },
  };
}

/**
 * Per-token rate limit (SPEC §11.4). It runs after the gates, so it only counts calls that would
 * otherwise execute; browser users are not limited.
 */
export function rateLimitMiddleware(
  options: RateLimitOptions | false,
): CommandMiddleware<ServerContext> {
  const limiter = options ? new TokenBucketLimiter(options) : undefined;
  return {
    name: 'rateLimit',
    before(call) {
      if (!limiter || call.ctx.actor.kind !== 'token') return;
      const result = limiter.take(call.ctx.actor.id);
      if (!result.ok) {
        throw BeaconError.rateLimited('Rate limit exceeded for this token', {
          retryAfterMs: result.retryAfterMs,
        });
      }
    },
  };
}

function toJson(value: unknown): JsonValue {
  return jsonValueSchema.parse(JSON.parse(JSON.stringify(value)));
}

function created(
  entity: ChangeInput['entity'],
  id: string,
  value: unknown,
): Omit<ChangeInput, 'actor'> {
  return {
    entity,
    op: 'create',
    ids: [id],
    patch: [{ op: 'add', path: '', value: toJson(value) }],
  };
}

type Mapper = (
  output: unknown,
  input: unknown,
) => Omit<ChangeInput, 'actor'> | Omit<ChangeInput, 'actor'>[];

const settingChange = (key: string, value: unknown): Omit<ChangeInput, 'actor'> => ({
  entity: 'settings',
  op: 'update',
  ids: [key],
  patch: [{ op: 'replace', path: '/value', value: toJson(value) }],
});

/** Parked values live in the venue settings: `fixture.park` / `fixture.unpark` change them. */
function parkedChange(output: unknown): Omit<ChangeInput, 'actor'> {
  const { venueId, parked } = output as { venueId: VenueId; parked: unknown };
  return {
    entity: 'venue',
    op: 'update',
    ids: [venueId],
    venueId,
    patch: [{ op: 'replace', path: '/settings/parked', value: toJson(parked) }],
  };
}

/** How each mutating command is described as a `show.changes` event. */
const CHANGE_MAPPERS: Readonly<Record<string, Mapper>> = {
  'show.create': (output) => {
    const show = showSchema.parse(output);
    return { ...created('show', show.id, show), showId: show.id, venueId: show.venueId };
  },
  'show.duplicate': (output) => {
    const show = showSchema.parse(output);
    return { ...created('show', show.id, show), showId: show.id, venueId: show.venueId };
  },
  'show.rename': (output) => {
    const show = showSchema.parse(output);
    return {
      entity: 'show',
      op: 'update',
      ids: [show.id],
      showId: show.id,
      venueId: show.venueId,
      patch: [
        { op: 'replace', path: '/name', value: show.name },
        { op: 'replace', path: '/updatedAt', value: show.updatedAt },
      ],
    };
  },
  'show.delete': (output) => {
    const { showId } = output as { showId: ShowId };
    return { entity: 'show', op: 'delete', ids: [showId], showId, patch: [] };
  },
  'show.open': (output) => {
    const show = showSchema.parse(output);
    return { ...settingChange('currentShowId', show.id), showId: show.id, venueId: show.venueId };
  },
  'venue.create': (output) => {
    const venue = venueSchema.parse(output);
    return { ...created('venue', venue.id, venue), venueId: venue.id };
  },
  'venue.rename': (output) => {
    const venue = venueSchema.parse(output);
    return {
      entity: 'venue',
      op: 'update',
      ids: [venue.id],
      venueId: venue.id,
      patch: [
        { op: 'replace', path: '/name', value: venue.name },
        { op: 'replace', path: '/updatedAt', value: venue.updatedAt },
      ],
    };
  },
  'venue.setHouseLook': (output) => {
    const venue = venueSchema.parse(output);
    return {
      entity: 'venue',
      op: 'update',
      ids: [venue.id],
      venueId: venue.id,
      patch: [
        { op: 'replace', path: '/settings/houseLook', value: toJson(venue.settings.houseLook) },
        { op: 'replace', path: '/updatedAt', value: venue.updatedAt },
      ],
    };
  },
  'fixture.park': (output) => parkedChange(output),
  'fixture.unpark': (output) => parkedChange(output),
  'venue.delete': (output) => {
    const { venueId } = output as { venueId: VenueId };
    return { entity: 'venue', op: 'delete', ids: [venueId], venueId, patch: [] };
  },
  'snapshot.create': (output) => {
    const snapshot = snapshotSchema.parse(output);
    return { ...created('snapshot', snapshot.id, snapshot), showId: snapshot.showId };
  },
  'snapshot.restore': (output) => {
    const { show, safetySnapshot } = snapshotRestore.output.parse(output);
    return [
      { ...created('snapshot', safetySnapshot.id, safetySnapshot), showId: show.id },
      // An update with an empty patch: clients reload everything of this show.
      {
        entity: 'show',
        op: 'update',
        ids: [show.id],
        showId: show.id,
        venueId: show.venueId,
        patch: [],
      },
    ];
  },
  'show.lock': () => settingChange('showLock', true),
  'show.unlock': () => settingChange('showLock', false),
};

/** Publishes a `show.changes` event for every successful show/venue/snapshot/lock mutation. */
export function changesMiddleware(): CommandMiddleware<ServerContext> {
  return {
    name: 'changes',
    after(call, outcome) {
      if (!outcome.ok) return;
      const { services, actor, recorder } = call.ctx;
      // Commands that write through an EntityWriter are described by what they recorded.
      if (!recorder.isEmpty) {
        for (const event of eventsFromChanges(recorder.changes, call.ctx.showId)) {
          services.changes.emit({ ...event, actor: summarizeActor(actor) });
        }
        return;
      }
      const mapper = CHANGE_MAPPERS[call.def.name];
      if (!mapper) return;
      const mapped = mapper(outcome.output, call.input);
      for (const event of Array.isArray(mapped) ? mapped : [mapped]) {
        services.changes.emit({ ...event, actor: summarizeActor(actor) });
      }
    },
  };
}
