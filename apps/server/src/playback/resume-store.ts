import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const RESUME_FILE = 'playback.resume.json';

const resumeStateSchema = z.object({
  showId: z.string(),
  grandMaster: z.number().min(0).max(1),
  blackout: z.boolean(),
  cuelists: z.array(
    z.object({
      cuelistId: z.string(),
      cueId: z.string().nullable(),
      cueIndex: z.number().int(),
      master: z.number().min(0).max(1),
      paused: z.boolean(),
    }),
  ),
});

/** What was running: enough to put the stage back after the server stopped unexpectedly. */
export type ResumeState = z.infer<typeof resumeStateSchema>;

const resumeFileSchema = resumeStateSchema.extend({
  /** When this was last known to be true (epoch ms). */
  aliveAt: z.number(),
  /** When this run of the server itself resumed, if it did. */
  resumedAt: z.number().nullable(),
});

/** Longer ago than this, the stage is not put back: the service is over. */
export const RESUME_MAX_AGE_MS = 15 * 60_000;
/** A run that resumed and died again within this time may have died of what it resumed. */
export const RESUME_MIN_RUN_MS = 60_000;
const ALIVE_EVERY_MS = 30_000;
const WRITE_DELAY_MS = 100;

export interface ResumeStoreOptions {
  dataDir: string;
  now: () => number;
  log: (message: string, error?: unknown) => void;
}

/**
 * Keeps the running cues and masters in `<data dir>/playback.resume.json` while the server runs.
 * A clean stop removes the file, so finding one at start-up means the previous run crashed, was
 * killed or lost power.
 */
export class ResumeStore {
  readonly #o: ResumeStoreOptions;
  readonly #path: string;
  /** What the previous run left behind, until {@link take}. */
  #last: ResumeState | null;
  #resumedAt: number | null = null;
  #capture: (() => ResumeState | null) | undefined;
  #written = '';
  #delay: NodeJS.Timeout | undefined;
  #alive: NodeJS.Timeout | undefined;

  constructor(options: ResumeStoreOptions) {
    this.#o = options;
    this.#path = join(options.dataDir, RESUME_FILE);
    this.#last = this.#read();
  }

  /** What to put back in the show the server starts with; null for any show opened later. */
  take(showId: string | null): ResumeState | null {
    const last = this.#last;
    this.#last = null;
    if (!last || last.showId !== showId) return null;
    this.#resumedAt = this.#o.now();
    this.#o.log('the server stopped unexpectedly; putting playback back as it was');
    return last;
  }

  start(capture: () => ResumeState | null): void {
    this.#capture = capture;
    this.#alive = setInterval(() => this.#write(true), ALIVE_EVERY_MS);
    this.#alive.unref();
  }

  /** Something may have changed: written a moment later, and only when it did. */
  changed(): void {
    if (!this.#capture || this.#delay) return;
    this.#delay = setTimeout(() => {
      this.#delay = undefined;
      this.#write(false);
    }, WRITE_DELAY_MS);
    this.#delay.unref();
  }

  /** A clean stop: nothing to put back next time. */
  stop(): void {
    this.#capture = undefined;
    clearTimeout(this.#delay);
    clearInterval(this.#alive);
    this.#delay = undefined;
    this.#remove();
  }

  #write(force: boolean): void {
    const state = this.#capture?.() ?? null;
    const json = JSON.stringify(state);
    if (!force && json === this.#written) return;
    this.#written = json;
    if (!state) {
      this.#remove();
      return;
    }
    try {
      const tmp = `${this.#path}.tmp`;
      const file = { ...state, aliveAt: this.#o.now(), resumedAt: this.#resumedAt };
      writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
      renameSync(tmp, this.#path);
    } catch (error) {
      this.#o.log('could not save what is playing', error);
    }
  }

  #remove(): void {
    try {
      rmSync(this.#path, { force: true });
    } catch (error) {
      this.#o.log('could not remove the saved playback state', error);
    }
  }

  #read(): ResumeState | null {
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch {
      return null; // The last stop was clean.
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return null; // Cut off by a power failure.
    }
    const parsed = resumeFileSchema.safeParse(raw);
    if (!parsed.success) return null;
    const { aliveAt, resumedAt, ...state } = parsed.data;
    if (Math.abs(this.#o.now() - aliveAt) > RESUME_MAX_AGE_MS) return null;
    if (resumedAt !== null && aliveAt - resumedAt < RESUME_MIN_RUN_MS) {
      this.#o.log('the server stopped again soon after putting playback back; starting fresh');
      return null;
    }
    return state;
  }
}
