/** Small helpers shared by the importers. Pure TypeScript, no platform APIs. */

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Truncate to `max` characters (code units), trimming trailing whitespace. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max).trimEnd();
}

/** Collapse whitespace and trim. */
export function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Lowercase ASCII slug, `-` separated. Returns `fallback` when nothing remains. */
export function slugify(text: string, max = 48, fallback = 'x'): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return slug || fallback;
}

/** Normalize to `#rrggbb` (lower case). Accepts `#rgb` and `#rrggbb[aa]`; undefined otherwise. */
export function normalizeHex(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color.trim());
  if (!m?.[1]) return undefined;
  let hex = m[1].toLowerCase();
  if (hex.length === 3) {
    hex = hex
      .split('')
      .map((c) => c + c)
      .join('');
  }
  return `#${hex.slice(0, 6)}`;
}

/** Number of distinct values (`2^bits`) minus one: the maximum raw DMX value. */
export function maxDmx(bytes: number): number {
  return 256 ** bytes - 1;
}

/**
 * Re-express an inclusive DMX range given in `fromBytes` resolution in `toBytes` resolution.
 * Widening pads the start with 0 and the end with 255 per extra byte; narrowing drops the least
 * significant bytes and bumps the start by one when a non-zero byte was dropped and the range
 * stays valid (the same rule the Open Fixture Library uses).
 */
export function scaleRange(
  from: number,
  to: number,
  fromBytes: number,
  toBytes: number,
): [number, number] {
  if (fromBytes === toBytes) return [from, to];
  if (toBytes > fromBytes) {
    const factor = 256 ** (toBytes - fromBytes);
    return [from * factor, to * factor + (factor - 1)];
  }
  const factor = 256 ** (fromBytes - toBytes);
  let start = Math.floor(from / factor);
  const end = Math.floor(to / factor);
  if (from % factor > 0 && start < end) start += 1;
  return [start, end];
}

/** Normalize a raw DMX value (given in `bytes` resolution) to 0..1. */
export function normalizeDmx(value: number, bytes: number): number {
  return clamp(value / maxDmx(bytes), 0, 1);
}

/** Parse a number, returning undefined for non-finite results. */
export function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** Round to a sensible number of decimals for stored physical values. */
export function round(value: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** Collects warnings, de-duplicating identical messages. */
export class WarningSink {
  private readonly seen = new Set<string>();
  readonly list: string[] = [];

  add(message: string): void {
    if (this.seen.has(message)) return;
    this.seen.add(message);
    this.list.push(message);
  }
}

/** The value when it is a string, otherwise the empty string. */
export function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
