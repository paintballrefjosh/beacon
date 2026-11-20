import type { ProPresenterEventPayload, ProPresenterSlide } from '@beacon/core';

/**
 * Where a connection is now, from the event stream: the presentation and slide (the slide's
 * label, group and text when known) and when the last slide event arrived (browser clock).
 */
export interface LiveSlide {
  presentation: { uuid: string; name: string } | null;
  slideIndex: number | null;
  slide?: Omit<ProPresenterSlide, 'index'>;
  /** Arrival of the last `slide` event (0 = none yet). */
  at: number;
}

/** What a trigger did last, from the `fired` events (`at` is the browser's clock). */
export interface FiredInfo {
  at: number;
  connectionId: string;
  command: string;
  ok: boolean;
  error?: string;
}

export interface ProPresenterFeedState {
  /** Where each connection is now (by connection id), once an event has said so. */
  slides: Readonly<Record<string, LiveSlide>>;
  /** Latest `fired` event per trigger id. */
  fired: Readonly<Record<string, FiredInfo>>;
}

const EMPTY: ProPresenterFeedState = { slides: {}, fired: {} };

/**
 * The live position of each ProPresenter connection and the latest firing of each trigger. It
 * lives outside the panels so "last fired" survives switching tabs (a hidden panel is
 * unmounted); the workspace keeps it fed while no ProPresenter panel is open.
 */
export class ProPresenterFeedStore {
  #state: ProPresenterFeedState = EMPTY;
  readonly #listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  getSnapshot = (): ProPresenterFeedState => this.#state;

  /**
   * Take note of an event. `slide` events move the slide; `status` events reset or confirm it
   * (the server sends one when a connection (re)connects and when the presentation changes, but
   * not for every slide). `fired` events are kept per trigger.
   */
  record(event: ProPresenterEventPayload, now: number = Date.now()): void {
    if (event.type === 'slide') {
      this.#setSlide(event.connectionId, {
        presentation: event.presentation,
        slideIndex: event.slideIndex,
        ...(event.slide ? { slide: event.slide } : {}),
        at: now,
      });
    } else if (event.type === 'status') {
      const known = this.#state.slides[event.connectionId];
      if (event.state !== 'connected') {
        if (known) this.#setSlide(event.connectionId, undefined);
        return;
      }
      const presentation = event.presentation ?? null;
      const slideIndex = event.slideIndex ?? null;
      const same =
        known !== undefined &&
        known.presentation?.uuid === presentation?.uuid &&
        known.slideIndex === slideIndex;
      this.#setSlide(event.connectionId, {
        presentation,
        slideIndex,
        ...(same && known.slide ? { slide: known.slide } : {}),
        at: known?.at ?? 0,
      });
    } else {
      this.#set({
        ...this.#state,
        fired: {
          ...this.#state.fired,
          [event.triggerId]: {
            at: now,
            connectionId: event.connectionId,
            command: event.command,
            ok: event.ok,
            ...(event.error !== undefined ? { error: event.error } : {}),
          },
        },
      });
    }
  }

  clear(): void {
    this.#set(EMPTY);
  }

  #setSlide(connectionId: string, live: LiveSlide | undefined): void {
    const slides = { ...this.#state.slides };
    if (live) slides[connectionId] = live;
    else delete slides[connectionId];
    this.#set({ ...this.#state, slides });
  }

  #set(next: ProPresenterFeedState): void {
    this.#state = next;
    for (const listener of [...this.#listeners]) listener();
  }
}

export const proPresenterFeed = new ProPresenterFeedStore();
