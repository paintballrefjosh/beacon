import { hasPermission, showChangeEventSchema } from '@beacon/core';
import type { Actor, Permission, ShowChangeEvent } from '@beacon/core';

/** Internal bus topic: credentials or roles changed, so open sockets must be re-checked. */
export const AUTH_CHANGED_TOPIC = 'auth.changed';

/** One server-side event for WebSocket fan-out (and, later, MCP notifications). */
export interface BusEvent {
  /** A WebSocket topic: `show.changes`, `audit`, `playback`, ... */
  topic: string;
  data: unknown;
  /** If set, only subscribers holding this permission receive it. */
  requires?: Permission;
  /** If set, only sessions of this actor (user or token) receive it (the `programmer` topic). */
  actor?: { kind: string; id: string };
  /**
   * If set, only sessions whose (current) actor passes this filter receive it (layout changes:
   * their owner and the holders of the role they are the default of).
   */
  audience?: (actor: Actor) => boolean;
}

export type BusListener = (event: BusEvent) => void;

/** Minimal synchronous pub/sub. Listener errors are isolated so one bad client cannot break others. */
export class EventBus {
  readonly #listeners = new Set<BusListener>();
  readonly #onError: (error: unknown) => void;

  constructor(onError: (error: unknown) => void = () => undefined) {
    this.#onError = onError;
  }

  subscribe(listener: BusListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  publish(event: BusEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.#onError(error);
      }
    }
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }
}

/** Entities whose change events are only delivered to subscribers holding the permission. */
const RESTRICTED: Partial<Record<ShowChangeEvent['entity'], Permission>> = {
  token: 'integrations.manage',
};

export type ChangeInput = Omit<ShowChangeEvent, 'at' | 'revision'> & {
  /** Restricts delivery to sessions whose actor passes the filter (not part of the event). */
  audience?: (actor: Actor) => boolean;
};

/**
 * Publishes `show.changes` events (SPEC §9.4, §9.6). It stamps each event with the time and a
 * monotonic per-show revision (in memory: it restarts from 0 with the process, and clients are
 * expected to refetch after reconnecting).
 */
export class ChangeEmitter {
  readonly #bus: EventBus;
  readonly #now: () => number;
  readonly #revisions = new Map<string, number>();

  constructor(bus: EventBus, now: () => number = Date.now) {
    this.#bus = bus;
    this.#now = now;
  }

  emit(change: ChangeInput): ShowChangeEvent {
    const { audience, ...rest } = change;
    const event: ShowChangeEvent = showChangeEventSchema.parse({
      ...rest,
      at: new Date(this.#now()).toISOString(),
      ...(change.showId ? { revision: this.#nextRevision(change.showId) } : {}),
    });
    const requires = RESTRICTED[event.entity];
    // Account changes go to the holders of `users.manage` and to the user concerned, whose own
    // screen follows an Admin changing their role or locking their layout.
    const effectiveAudience =
      audience ??
      (event.entity === 'user'
        ? (actor: Actor) =>
            hasPermission(actor, 'users.manage') ||
            (actor.kind === 'user' && event.ids.includes(actor.id))
        : undefined);
    this.#bus.publish({
      topic: 'show.changes',
      data: event,
      ...(requires ? { requires } : {}),
      ...(effectiveAudience ? { audience: effectiveAudience } : {}),
    });
    return event;
  }

  #nextRevision(showId: string): number {
    const next = (this.#revisions.get(showId) ?? 0) + 1;
    this.#revisions.set(showId, next);
    return next;
  }
}
