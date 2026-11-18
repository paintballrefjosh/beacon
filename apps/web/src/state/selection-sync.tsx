import { selectionSet } from '@beacon/core';
import { useEffect, useRef } from 'react';
import { useLiveCommand } from '../api/live-command.js';
import { useProgrammer } from '../api/programmer.js';
import { useCan } from '../api/session.js';
import { fixtureSelection } from './selection.js';

/** How long a local selection change waits for more changes before it is sent. */
export const SELECTION_DEBOUNCE_MS = 80;
/** After our own `selection.set` settles, server pushes that disagree are stale echoes. */
export const SELECTION_QUIET_MS = 400;

export interface SelectionStore {
  get(): readonly string[];
  set(ids: Iterable<string>): void;
  subscribe(listener: () => void): () => void;
}

export interface SelectionSyncOptions {
  store: SelectionStore;
  /** Send a selection to the server; resolves to the selection it now holds, `undefined` on failure. */
  send: (ids: string[]) => Promise<readonly string[] | undefined>;
  debounceMs?: number;
  quietMs?: number;
  now?: () => number;
}

const same = (a: readonly string[] | null, b: readonly string[] | null): boolean =>
  a !== null && b !== null && a.length === b.length && a.every((id, i) => id === b[i]);

/**
 * Keeps the client selection store and the server's programmer selection in step.
 *
 * - Local changes are debounced and coalesced into `selection.set` (one request in flight, the
 *   latest selection always wins).
 * - Server pushes (`receive`) are applied to the store unless a local change is waiting or
 *   still in flight, or the push is a stale echo of something we just sent. A push that
 *   changes the store does not send anything back: the store notifies, sees it equals what the
 *   server holds, and stops. That is what prevents sync loops.
 */
export class SelectionSync {
  readonly #store: SelectionStore;
  readonly #send: SelectionSyncOptions['send'];
  readonly #debounceMs: number;
  readonly #quietMs: number;
  readonly #now: () => number;
  /** The selection the server is known to hold (`null` before the first push). */
  #server: readonly string[] | null = null;
  #sent: readonly string[] | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #draining: Promise<void> | null = null;
  #settledAt = Number.NEGATIVE_INFINITY;
  #off: (() => void) | undefined;

  constructor(options: SelectionSyncOptions) {
    this.#store = options.store;
    this.#send = options.send;
    this.#debounceMs = options.debounceMs ?? SELECTION_DEBOUNCE_MS;
    this.#quietMs = options.quietMs ?? SELECTION_QUIET_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Start watching the store. Returns the stop function. */
  start(): () => void {
    this.#off = this.#store.subscribe(() => this.#onLocalChange());
    return () => this.stop();
  }

  stop(): void {
    this.#off?.();
    this.#off = undefined;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Is a local change waiting to be sent or in flight? */
  get dirty(): boolean {
    return this.#timer !== undefined || this.#draining !== null;
  }

  #onLocalChange(): void {
    const current = this.#store.get();
    if (this.#draining === null && same(current, this.#server)) {
      // Changed back to what the server holds (or applied from the server): nothing to send.
      clearTimeout(this.#timer);
      this.#timer = undefined;
      return;
    }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#drain();
    }, this.#debounceMs);
  }

  #drain(): Promise<void> {
    this.#draining ??= (async () => {
      try {
        while (!same(this.#store.get(), this.#sent)) {
          const ids = [...this.#store.get()];
          this.#sent = ids;
          const result = await this.#send(ids);
          if (!result) break; // failed (already reported): stop instead of retrying forever
          this.#server = [...result];
          this.#settledAt = this.#now();
        }
      } finally {
        this.#draining = null;
      }
    })();
    return this.#draining;
  }

  /** Send any waiting change now and wait until the server holds the current selection. */
  async flush(): Promise<void> {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      void this.#drain();
    }
    while (this.#draining) await this.#draining;
  }

  /** The server's selection changed (WS `programmer` event or `GET /programmer`). */
  receive(selection: readonly string[], force = false): void {
    if (!force) {
      if (this.dirty) return; // our newer local selection is about to overwrite it
      if (!same(selection, this.#server) && this.#now() - this.#settledAt < this.#quietMs) return;
    }
    this.#server = [...selection];
    this.#sent = this.#server;
    this.#store.set(selection);
  }
}

let active: SelectionSync | null = null;

/**
 * Send a pending selection change to the server now (resolves when it has arrived). Call it
 * before a command that reads the server-side selection: highlight, next/prev, record.
 */
export function flushSelectionSync(): Promise<void> {
  return active ? active.flush() : Promise.resolve();
}

/**
 * Apply a selection the server just reported in a command result (`selection.next/prev`): it
 * goes into the store without being sent back.
 */
export function applyServerSelection(selection: readonly string[]): void {
  if (active) active.receive(selection, true);
  else fixtureSelection.set(selection);
}

/**
 * Mirrors the client selection store to the server programmer selection and applies server
 * pushes back (see {@link SelectionSync}). Mount once in the workspace; renders nothing.
 */
export function SelectionSyncHost() {
  const can = useCan();
  const enabled = can('program.edit');
  const run = useLiveCommand();
  const runRef = useRef(run);
  runRef.current = run;
  const buffer = useProgrammer();
  const syncRef = useRef<SelectionSync | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const sync = new SelectionSync({
      store: fixtureSelection,
      send: async (ids) => (await runRef.current(selectionSet, { fixtureIds: ids }))?.selection,
    });
    syncRef.current = sync;
    active = sync;
    const stop = sync.start();
    return () => {
      stop();
      if (active === sync) active = null;
      syncRef.current = null;
    };
  }, [enabled]);

  const key = buffer?.selection.join(',') ?? null;
  useEffect(() => {
    if (buffer && enabled) syncRef.current?.receive(buffer.selection);
    // Only a change of the selection itself matters, not other buffer fields.
  }, [key, enabled]);

  return null;
}
