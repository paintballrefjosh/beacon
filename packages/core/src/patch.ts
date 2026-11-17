/**
 * Pure patch helpers (SPEC §4.3): overlap detection, free ranges, "next free address" and
 * sequential packing. No I/O, so the server uses them for validation and the browser UI can use
 * the very same code for live feedback.
 */

/** Highest DMX address in a universe. */
export const DMX_MAX_ADDRESS = 512;

/** The DMX range one patched fixture occupies. */
export interface PatchSpan {
  id: string;
  universe: number;
  /** First address (1..512). */
  address: number;
  /** Number of addresses the fixture's mode occupies. */
  footprint: number;
}

/** Last address a span occupies (inclusive). */
export function spanEnd(span: Pick<PatchSpan, 'address' | 'footprint'>): number {
  return span.address + span.footprint - 1;
}

/** Whether a span runs past address 512 (or starts before 1). */
export function spanOverflows(span: Pick<PatchSpan, 'address' | 'footprint'>): boolean {
  return span.address < 1 || spanEnd(span) > DMX_MAX_ADDRESS;
}

/** Two fixtures that occupy at least one common address. */
export interface PatchOverlap {
  a: string;
  b: string;
  universe: number;
  /** First and last shared address (inclusive). */
  from: number;
  to: number;
}

/**
 * All overlapping pairs. With `only`, pairs are reported only when at least one side is in the
 * set (so unrelated, pre-existing overlaps do not block an edit). Identical double-patching
 * (same address and footprint) is an overlap like any other.
 */
export function findOverlaps(
  spans: readonly PatchSpan[],
  only?: ReadonlySet<string>,
): PatchOverlap[] {
  const byUniverse = new Map<number, PatchSpan[]>();
  for (const span of spans) {
    const list = byUniverse.get(span.universe);
    if (list) list.push(span);
    else byUniverse.set(span.universe, [span]);
  }
  const result: PatchOverlap[] = [];
  for (const [universe, list] of byUniverse) {
    list.sort((p, q) => p.address - q.address || p.id.localeCompare(q.id));
    for (let i = 0; i < list.length; i++) {
      const first = list[i] as PatchSpan;
      const firstEnd = spanEnd(first);
      for (let j = i + 1; j < list.length; j++) {
        const second = list[j] as PatchSpan;
        if (second.address > firstEnd) break;
        if (only && !only.has(first.id) && !only.has(second.id)) continue;
        result.push({
          a: first.id,
          b: second.id,
          universe,
          from: second.address,
          to: Math.min(firstEnd, spanEnd(second)),
        });
      }
    }
  }
  return result;
}

export interface AddressRange {
  from: number;
  to: number;
}

/** The unoccupied ranges of one universe (1..512), in address order. */
export function freeRanges(
  spans: readonly Pick<PatchSpan, 'address' | 'footprint'>[],
): AddressRange[] {
  const sorted = [...spans].sort((p, q) => p.address - q.address);
  const free: AddressRange[] = [];
  let cursor = 1;
  for (const span of sorted) {
    if (span.address > cursor)
      free.push({ from: cursor, to: Math.min(span.address - 1, DMX_MAX_ADDRESS) });
    cursor = Math.max(cursor, spanEnd(span) + 1);
    if (cursor > DMX_MAX_ADDRESS) break;
  }
  if (cursor <= DMX_MAX_ADDRESS) free.push({ from: cursor, to: DMX_MAX_ADDRESS });
  return free;
}

/** First address in a universe where `length` contiguous addresses are free, or null. */
export function firstFit(
  spans: readonly Pick<PatchSpan, 'address' | 'footprint'>[],
  length: number,
): number | null {
  if (length < 1 || length > DMX_MAX_ADDRESS) return null;
  for (const range of freeRanges(spans)) {
    if (range.to - range.from + 1 >= length) return range.from;
  }
  return null;
}

export interface NextFreeResult {
  /** The universe that was asked about. */
  universe: number;
  /** Channels needed: `count × footprint`. */
  length: number;
  /** First start address in `universe` where everything fits, or null. */
  address: number | null;
  /** When `address` is null: the first later universe (and address) that can take it. */
  suggestion: { universe: number; address: number } | null;
  /** Why nothing fits at all (more than 512 channels needed). */
  reason?: string;
}

export interface NextFreeOptions {
  universe: number;
  footprint: number;
  count: number;
  /** Highest universe to suggest. Default 63999. */
  maxUniverse?: number;
  /** How many universes after `universe` to inspect for a suggestion. Default 64. */
  searchUniverses?: number;
}

/**
 * Find the first contiguous range for `count` fixtures of `footprint` channels in a universe;
 * when the universe has no room, suggest the first following universe that does.
 */
export function nextFree(spans: readonly PatchSpan[], options: NextFreeOptions): NextFreeResult {
  const length = options.footprint * options.count;
  const result: NextFreeResult = {
    universe: options.universe,
    length,
    address: null,
    suggestion: null,
  };
  if (length > DMX_MAX_ADDRESS) {
    result.reason = `${options.count} × ${options.footprint} = ${length} channels do not fit in one universe (max ${DMX_MAX_ADDRESS})`;
    return result;
  }
  const inUniverse = (u: number) => spans.filter((s) => s.universe === u);
  result.address = firstFit(inUniverse(options.universe), length);
  if (result.address !== null) return result;
  const last = Math.min(
    options.maxUniverse ?? 63999,
    options.universe + (options.searchUniverses ?? 64),
  );
  for (let u = options.universe + 1; u <= last; u++) {
    const address = firstFit(inUniverse(u), length);
    if (address !== null) {
      result.suggestion = { universe: u, address };
      break;
    }
  }
  return result;
}

export interface PackOptions {
  /** Unused addresses left between consecutive fixtures. Default 0. */
  gap?: number;
  /** Continue in the next universe when a fixture no longer fits. Default true. */
  wrapUniverses?: boolean;
  /** Highest universe allowed. Default 63999. */
  maxUniverse?: number;
}

export interface PackPlacement {
  universe: number;
  address: number;
  /** True when the fixture was moved to a following universe because it did not fit. */
  wrapped: boolean;
}

export type PackResult =
  { ok: true; placements: PackPlacement[] } | { ok: false; failedIndex: number; reason: string };

/** Lay fixtures out one after another, in order, starting at `start`. */
export function packSequential(
  footprints: readonly number[],
  start: { universe: number; address: number },
  options: PackOptions = {},
): PackResult {
  const gap = options.gap ?? 0;
  const wrap = options.wrapUniverses ?? true;
  const maxUniverse = options.maxUniverse ?? 63999;
  const placements: PackPlacement[] = [];
  let universe = start.universe;
  let address = start.address;
  for (let i = 0; i < footprints.length; i++) {
    const footprint = footprints[i] as number;
    let wrapped = false;
    if (address + footprint - 1 > DMX_MAX_ADDRESS) {
      if (!wrap || i === 0) {
        // The first fixture sits exactly where the caller asked; only later ones may wrap.
        return {
          ok: false,
          failedIndex: i,
          reason: `fixture ${i + 1} would run past address ${DMX_MAX_ADDRESS} in universe ${universe}`,
        };
      }
      universe += 1;
      address = 1;
      wrapped = true;
      if (footprint > DMX_MAX_ADDRESS || universe > maxUniverse) {
        return { ok: false, failedIndex: i, reason: `no universe left for fixture ${i + 1}` };
      }
    }
    placements.push({ universe, address, wrapped });
    address += footprint + gap;
  }
  return { ok: true, placements };
}
