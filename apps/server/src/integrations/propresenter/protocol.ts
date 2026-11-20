import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';

// ProPresenter 7 network API (v7.9+, "Settings > Network > Enable Network", HTTP, JSON).
//
// ALL knowledge of the wire format lives in this module: the zod schemas that read ProPresenter's
// responses, the normalised types the rest of Beacon works with, and the splitter for the
// chunked update stream. The shapes below are written from the published API documentation and
// are deliberately lenient (unknown fields ignored, several spellings accepted) because there is
// no ProPresenter to test against here. UNVERIFIED ASSUMPTIONS, check them on a real machine:
//
//  1. `GET /version` returns JSON with a `version` (or `api_version`) string.
//  2. `GET /v1/presentation/slide_index` returns
//     `{ "presentation_index": { "index": 3, "presentation_id": { "uuid", "name", "index" } } }`,
//     with `presentation_index: null` when nothing is active. The slide index is 0-based and
//     counts across all slide groups of the presentation.
//  3. `GET /v1/presentation/active` and `GET /v1/presentation/{uuid}` return
//     `{ "presentation": { "id": { "uuid", "name" }, "groups": [ { "name", "slides": [
//     { "text", "label", "enabled", ... } ] } ] } }`.
//  4. `POST /v1/status/updates` with a JSON array of endpoint names (`["presentation/slide_index",
//     "presentation/active"]`) keeps the response open and writes one JSON object per update,
//     `{ "url": "presentation/slide_index", "data": <same body as the GET> }`. Messages may be
//     separated by newlines, CRLFs or nothing at all: the splitter does not care.
//  5. A slide index update always carries the presentation it belongs to, so a presentation
//     switch cannot be mistaken for a slide change inside the old presentation.

/** The two endpoints Beacon subscribes to on the update stream. */
export const STREAM_ENDPOINTS = ['presentation/slide_index', 'presentation/active'] as const;

/** A presentation as ProPresenter identifies it. */
export interface PresentationRef {
  uuid: string;
  name: string;
}

/** One slide of a presentation, flattened across slide groups. */
export interface SlideInfo {
  index: number;
  label: string;
  group: string;
  text: string;
}

export interface PresentationInfo {
  presentation: PresentationRef;
  slides: SlideInfo[];
}

/** What a response or stream message tells us about the live state. */
export type Observation =
  /** The slide changed. `presentation` is null when nothing is active (then `index` is null). */
  | { kind: 'slide'; presentation: PresentationRef | null; index: number | null }
  /** The active presentation changed (the slide index is not known from this message). */
  | { kind: 'presentation'; presentation: PresentationRef | null };

const loose = z.looseObject;

const presentationIdSchema = loose({
  uuid: z.string().min(1),
  name: z.string().optional(),
});

const nullish = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]).optional();

const slideIndexBodySchema = loose({
  presentation_index: nullish(
    loose({
      index: z.number().int().min(0).nullable().optional(),
      presentation_id: presentationIdSchema.nullable().optional(),
    }),
  ),
});

const activeBodySchema = loose({
  presentation: nullish(
    loose({
      id: presentationIdSchema.nullable().optional(),
      groups: z
        .array(
          loose({
            name: z.string().nullable().optional(),
            slides: z
              .array(
                loose({
                  text: z.string().nullable().optional(),
                  label: z.string().nullable().optional(),
                  enabled: z.boolean().optional(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});

const versionBodySchema = loose({
  version: z.union([z.string(), z.number()]).optional(),
  api_version: z.union([z.string(), z.number()]).optional(),
  name: z.string().optional(),
  host_description: z.string().optional(),
});

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

function ref(
  id: { uuid: string; name?: string | undefined } | null | undefined,
): PresentationRef | null {
  return id ? { uuid: id.uuid, name: id.name ?? '' } : null;
}

/** `GET /version`: ProPresenter's version text, or a ProtocolError if this is not ProPresenter. */
export function parseVersion(body: unknown): string {
  const parsed = versionBodySchema.safeParse(body);
  if (!parsed.success) throw new ProtocolError('GET /version did not return a JSON object');
  const v = parsed.data;
  const version = v.version ?? v.api_version;
  if (version === undefined) throw new ProtocolError('GET /version has no version field');
  return String(version);
}

/** `GET /v1/presentation/slide_index` (and the stream message of the same endpoint). */
export function parseSlideIndex(body: unknown): Extract<Observation, { kind: 'slide' }> {
  const parsed = slideIndexBodySchema.safeParse(body);
  if (!parsed.success) throw new ProtocolError('unexpected slide_index response');
  const entry = parsed.data.presentation_index;
  if (!entry) return { kind: 'slide', presentation: null, index: null };
  const presentation = ref(entry.presentation_id);
  if (!presentation) return { kind: 'slide', presentation: null, index: null };
  return { kind: 'slide', presentation, index: entry.index ?? null };
}

/** `GET /v1/presentation/active` (and the stream message of the same endpoint). */
export function parseActive(body: unknown): Extract<Observation, { kind: 'presentation' }> {
  const parsed = activeBodySchema.safeParse(body);
  if (!parsed.success) throw new ProtocolError('unexpected presentation/active response');
  return { kind: 'presentation', presentation: ref(parsed.data.presentation?.id) };
}

/** `GET /v1/presentation/{uuid}`: the presentation's slides, flattened in slide group order. */
export function parsePresentation(body: unknown, fallback: PresentationRef): PresentationInfo {
  const parsed = activeBodySchema.safeParse(body);
  if (!parsed.success || !parsed.data.presentation) {
    throw new ProtocolError('unexpected presentation response');
  }
  const p = parsed.data.presentation;
  const slides: SlideInfo[] = [];
  for (const group of p.groups ?? []) {
    for (const slide of group.slides ?? []) {
      slides.push({
        index: slides.length,
        label: slide.label ?? '',
        group: group.name ?? '',
        text: slide.text ?? '',
      });
    }
  }
  return { presentation: ref(p.id) ?? fallback, slides };
}

const streamMessageSchema = loose({ url: z.string(), data: z.unknown() });

/**
 * One message of the update stream as an Observation, or null for endpoints Beacon does not
 * use. A message that is JSON but not the expected shape is a ProtocolError.
 */
export function parseStreamMessage(value: unknown): Observation | null {
  const message = streamMessageSchema.safeParse(value);
  if (!message.success) throw new ProtocolError('stream message has no url');
  const url = message.data.url.replace(/^\/+/, '').replace(/^v1\//, '');
  if (url === 'presentation/slide_index') return parseSlideIndex(message.data.data);
  if (url === 'presentation/active') return parseActive(message.data.data);
  return null;
}

/**
 * Splits a byte stream into complete top-level JSON values (objects or arrays), whatever
 * separates them (newline, CRLF, nothing) and wherever the network cuts the chunks. A value is
 * complete when its braces balance outside strings. Bytes between values are skipped.
 */
export class JsonStreamSplitter {
  readonly #decoder = new StringDecoder('utf8');
  readonly #maxValueBytes: number;
  #buffer = '';
  #depth = 0;
  #inString = false;
  #escaped = false;
  #scanned = 0;
  #start = -1;

  constructor(maxValueBytes = 4 * 1024 * 1024) {
    this.#maxValueBytes = maxValueBytes;
  }

  /** Feed bytes; returns the text of every value completed by them, in order. */
  push(chunk: Buffer | string): string[] {
    this.#buffer += typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
    const out: string[] = [];
    for (let i = this.#scanned; i < this.#buffer.length; i++) {
      const c = this.#buffer.charCodeAt(i);
      if (this.#inString) {
        if (this.#escaped) this.#escaped = false;
        else if (c === 0x5c) this.#escaped = true;
        else if (c === 0x22) this.#inString = false;
        continue;
      }
      if (c === 0x22) {
        if (this.#depth > 0) this.#inString = true;
      } else if (c === 0x7b || c === 0x5b) {
        if (this.#depth === 0) this.#start = i;
        this.#depth++;
      } else if (c === 0x7d || c === 0x5d) {
        if (this.#depth > 0) {
          this.#depth--;
          if (this.#depth === 0) {
            out.push(this.#buffer.slice(this.#start, i + 1));
            this.#start = -1;
          }
        }
      }
    }
    this.#scanned = this.#buffer.length;
    if (this.#depth === 0) {
      this.#buffer = '';
      this.#scanned = 0;
    } else if (this.#start > 0) {
      this.#buffer = this.#buffer.slice(this.#start);
      this.#scanned -= this.#start;
      this.#start = 0;
    }
    if (this.#buffer.length > this.#maxValueBytes) {
      throw new ProtocolError('update stream message too large');
    }
    return out;
  }
}
