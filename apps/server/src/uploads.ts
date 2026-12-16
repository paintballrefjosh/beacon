import { newId } from '@beacon/core';
import type { PartsSource } from './catalog/show-parts.js';
import type { PreparedMvr } from './mvr/prepare.js';
import type { ParsedVistaShow } from './vista/parse.js';

/** How long an uploaded file waits for the command that uses it. */
export const UPLOAD_TTL_MS = 30 * 60 * 1000;
/** All pending uploads together are capped; the oldest go first. */
export const UPLOAD_TOTAL_BYTES = 256 * 1024 * 1024;

interface Entry<T> {
  value: T;
  size: number;
  expiresAt: number;
}

/**
 * A small in-memory store for files that were uploaded before the command that uses them (an MVR
 * file, the pictures of a just-imported GDTF). Entries expire, and the total size is capped:
 * nothing here is data of record, losing it only means "upload again".
 */
export class TempStore<T> {
  readonly #entries = new Map<string, Entry<T>>();
  #total = 0;

  constructor(
    private readonly now: () => number,
    private readonly ttlMs = UPLOAD_TTL_MS,
    private readonly maxTotalBytes = UPLOAD_TOTAL_BYTES,
  ) {}

  /** Store a value under `id` (default: a fresh id); returns the id. */
  put(value: T, size: number, id: string = newId()): string {
    this.delete(id);
    this.#evict();
    while (this.#total + size > this.maxTotalBytes && this.#entries.size > 0) {
      const oldest = this.#entries.keys().next().value as string;
      this.delete(oldest);
    }
    this.#entries.set(id, { value, size, expiresAt: this.now() + this.ttlMs });
    this.#total += size;
    return id;
  }

  get(id: string): T | undefined {
    this.#evict();
    return this.#entries.get(id)?.value;
  }

  delete(id: string): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#total -= entry.size;
    this.#entries.delete(id);
  }

  #evict(): void {
    const now = this.now();
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.delete(id);
    }
  }
}

/** A picture of a profile, ready to be stored (`GET /profiles/{id}/resources/{name}`). */
export interface ProfileResourceFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export interface Uploads {
  /** Uploaded MVR files, unpacked, by upload id. */
  mvr: TempStore<PreparedMvr>;
  /** Vista show files read for import, by upload id. */
  vista: TempStore<ParsedVistaShow>;
  /** Show files read for `show.importParts`, by upload id. */
  showParts: TempStore<PartsSource>;
  /**
   * Pictures extracted from a GDTF at import preview, by the (random) id of the previewed
   * profile; `profile.add` stores them with the profile it creates.
   */
  profileResources: TempStore<ProfileResourceFile[]>;
}

export function createUploads(now: () => number): Uploads {
  return {
    mvr: new TempStore(now),
    vista: new TempStore(now),
    showParts: new TempStore(now),
    profileResources: new TempStore(now),
  };
}
