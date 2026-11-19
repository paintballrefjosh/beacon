import { tempoSet, tempoTap } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { liveKeys } from './live-feed.js';
import { useLiveCommand } from './live-command.js';
import { usePlaybackLive } from './playback.js';

/** A tempo reading: the BPM and where in the beat it was at `at` (ms since the epoch). */
export interface TempoSample {
  bpm: number;
  /** 0..1 inside the current beat. */
  beatPhase: number;
  at: number;
}

/** Slowest and fastest tempo the server accepts (`tempo.set`). */
export const MIN_BPM = 20;
export const MAX_BPM = 300;
/** A beat phase error below this is not worth re-anchoring for (round-trip jitter). */
const PHASE_TOLERANCE = 0.03;
/** How often the beat phase is re-read from the server while a tempo control is on screen. */
export const TEMPO_RESYNC_MS = 10_000;

/**
 * The client's model of the global tempo: a running beat counter that the server's readings
 * (`GET /playback`, playback events) pin down. Between readings it runs by itself at the last
 * BPM, so the beat indicator and the plan's tempo-synced preview move smoothly and stay on the
 * server's beat without any per-frame traffic.
 *
 * `beats(now)` is monotonic across re-syncs: a new reading moves the counter by the smallest
 * amount that matches the reported beat phase, so a `tempo` effect at 1/2 speed does not jump
 * to the other half-beat.
 */
export class TempoClock {
  #bpm = 0;
  #anchorBeats = 0;
  #anchorAt = 0;

  /** The BPM, or `null` before the first reading. */
  get bpm(): number | null {
    return this.#bpm > 0 ? this.#bpm : null;
  }

  get ready(): boolean {
    return this.#bpm > 0;
  }

  /** Beats since the clock was first set (fractional). 0 before the first reading. */
  beats(now: number): number {
    if (this.#bpm <= 0) return 0;
    return this.#anchorBeats + ((now - this.#anchorAt) * this.#bpm) / 60_000;
  }

  /** Position in the current beat, 0..1. */
  phase(now: number): number {
    const beats = this.beats(now);
    return beats - Math.floor(beats);
  }

  /** Take a reading from the server. */
  update(sample: TempoSample): void {
    if (this.#bpm <= 0) {
      this.#bpm = sample.bpm;
      this.#anchorBeats = sample.beatPhase;
      this.#anchorAt = sample.at;
      return;
    }
    const predicted = this.beats(sample.at);
    const whole = Math.round(predicted - sample.beatPhase);
    const beats = whole + sample.beatPhase;
    if (sample.bpm === this.#bpm && Math.abs(beats - predicted) < PHASE_TOLERANCE) return;
    this.#bpm = sample.bpm;
    this.#anchorBeats = beats;
    this.#anchorAt = sample.at;
  }

  /** Change the BPM now (the user just set it), keeping the beat position. */
  setBpm(bpm: number, now: number): void {
    if (this.#bpm <= 0) {
      this.#bpm = bpm;
      this.#anchorBeats = 0;
      this.#anchorAt = now;
      return;
    }
    this.#anchorBeats = this.beats(now);
    this.#anchorAt = now;
    this.#bpm = bpm;
  }
}

/** How much of a beat the indicator stays lit (the "flash"). */
export const BEAT_FLASH_FRACTION = 0.18;

/**
 * Brightness of the beat indicator: 1 right on the beat, falling to 0 over
 * {@link BEAT_FLASH_FRACTION} of the beat, and 0 for the rest.
 */
export function beatFlashLevel(phase: number): number {
  const p = phase - Math.floor(phase);
  return p >= BEAT_FLASH_FRACTION ? 0 : 1 - p / BEAT_FLASH_FRACTION;
}

/** Parse BPM text ("128", "127,5"); `null` when it is not a tempo the server accepts. */
export function parseBpm(text: string): number | null {
  const value = Number(text.trim().replace(',', '.'));
  if (!Number.isFinite(value) || value < MIN_BPM || value > MAX_BPM) return null;
  return Math.round(value * 10) / 10;
}

export interface TempoClockApi {
  /** `null` until the server has reported a tempo. */
  bpm: number | null;
  /** The running beat counter; read it in `requestAnimationFrame`, never render from it. */
  clock: TempoClock;
}

/**
 * The tempo, read only: the BPM and a {@link TempoClock} that follows the server's beat. For
 * animations (the 2D plan's tempo-synced preview) that must not start timers or send commands.
 */
export function useTempoClock(): TempoClockApi {
  const live = usePlaybackLive();
  const clock = useMemo(() => new TempoClock(), []);
  const sample = live.tempo;
  useEffect(() => {
    if (sample) clock.update(sample);
  }, [clock, sample]);
  return { bpm: sample?.bpm ?? null, clock };
}

export interface TempoApi extends TempoClockApi {
  tap(): void;
  set(bpm: number): void;
}

/**
 * The global tempo with its two commands (`tempo.tap`, `tempo.set`). While a component using it is mounted, the beat phase is
 * re-read from the server every {@link TEMPO_RESYNC_MS} (and right after a command), so the
 * local clock cannot drift away from the output.
 */
export function useTempo(): TempoApi {
  const { bpm, clock } = useTempoClock();
  const run = useLiveCommand();
  const queryClient = useQueryClient();

  const resync = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: liveKeys.playbackSnapshot });
  }, [queryClient]);
  useEffect(() => {
    const timer = setInterval(resync, TEMPO_RESYNC_MS);
    return () => clearInterval(timer);
  }, [resync]);

  const runRef = useRef(run);
  runRef.current = run;
  const tap = useCallback(() => {
    void runRef.current(tempoTap, {}).then((result) => {
      if (!result) return;
      clock.setBpm(result.bpm, Date.now());
      resync();
    });
  }, [clock, resync]);
  const set = useCallback(
    (bpm: number) => {
      clock.setBpm(bpm, Date.now());
      void runRef.current(tempoSet, { bpm }).then((result) => {
        if (result) resync();
      });
    },
    [clock, resync],
  );

  return { bpm, clock, tap, set };
}
