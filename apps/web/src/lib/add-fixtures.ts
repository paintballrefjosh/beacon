import { DMX_MAX_ADDRESS, packSequential } from '@beacon/core';

/** Fill a name template: `{n}` is the fixture number, `{i}` the 1-based position in the batch. */
export function renderNameTemplate(template: string, number: number, index: number): string {
  return template.replaceAll('{n}', String(number)).replaceAll('{i}', String(index + 1));
}

/** The template Beacon suggests: the profile's short name followed by the fixture number. */
export function defaultNameTemplate(shortName: string): string {
  return `${shortName} {n}`;
}

/**
 * The server appends " {n}" to a template without placeholders when adding more than one
 * fixture (names would otherwise be identical); the preview does the same so it is truthful.
 */
export function effectiveTemplate(template: string, count: number): string {
  const base = template.trim();
  if (count > 1 && !/\{[ni]\}/.test(base)) return `${base} {n}`.trim();
  return base;
}

export interface PreviewItem {
  index: number;
  number: number;
  name: string;
  /** `null` when the fixtures are left unpatched. */
  universe: number | null;
  address: number | null;
  endAddress: number | null;
  /** The fixture moved to the next universe because the previous one was full. */
  wrapped: boolean;
}

export interface PreviewInput {
  count: number;
  footprint: number;
  startNumber: number;
  numberStep: number;
  nameTemplate: string;
  /** `null` universe or address: leave the fixtures unpatched. */
  universe: number | null;
  address: number | null;
  gap: number;
  wrapUniverses: boolean;
}

export type Preview =
  | { ok: true; items: PreviewItem[]; wraps: number[] }
  | { ok: false; items: PreviewItem[]; reason: string };

/**
 * What `fixture.add` would create, computed with the same packing rules as the server, so the
 * dialog can show the resulting numbers, names and addresses (and wrap warnings) live.
 */
export function previewAddFixtures(input: PreviewInput): Preview {
  const count = Math.max(0, Math.trunc(input.count));
  const template = effectiveTemplate(input.nameTemplate, count);
  const base = (index: number): PreviewItem => {
    const number = input.startNumber + index * input.numberStep;
    return {
      index,
      number,
      name: renderNameTemplate(template, number, index),
      universe: null,
      address: null,
      endAddress: null,
      wrapped: false,
    };
  };
  const unpatched = Array.from({ length: count }, (_, i) => base(i));
  if (input.universe === null || input.address === null) {
    return { ok: true, items: unpatched, wraps: [] };
  }
  if (input.footprint < 1) return { ok: false, items: unpatched, reason: 'footprint' };
  const packed = packSequential(
    Array.from({ length: count }, () => input.footprint),
    { universe: input.universe, address: input.address },
    { gap: input.gap, wrapUniverses: input.wrapUniverses },
  );
  if (!packed.ok) {
    const placed = unpatched.slice(0, packed.failedIndex);
    return { ok: false, items: placed.length > 0 ? placed : unpatched, reason: packed.reason };
  }
  const items = unpatched.map((item, i) => {
    const placement = packed.placements[i];
    if (!placement) return item;
    return {
      ...item,
      universe: placement.universe,
      address: placement.address,
      endAddress: placement.address + input.footprint - 1,
      wrapped: placement.wrapped,
    };
  });
  return {
    ok: true,
    items,
    wraps: items.flatMap((item) => (item.wrapped ? [item.index] : [])),
  };
}

/** Does `address` + `footprint` stay inside one universe? */
export function fitsUniverse(address: number, footprint: number): boolean {
  return address >= 1 && address + footprint - 1 <= DMX_MAX_ADDRESS;
}

/** A patched fixture, as the Add Fixtures form compares the new ones against. */
export interface ExistingSpan {
  number: number;
  name: string;
  universe: number;
  start: number;
  end: number;
}

/** Why the start address cannot be used (the fixtures would not fit, or are not alone there). */
export type PlacementProblem =
  | {
      kind: 'overflow';
      /** Channels the whole batch needs, gaps included. */
      needed: number;
      address: number;
      /** Channels left in the universe from `address`. */
      left: number;
      universe: number;
    }
  | {
      kind: 'overlap';
      /** The span of the new fixtures that run into others, in the first universe it happens. */
      universe: number;
      from: number;
      to: number;
      /** The fixtures already there. */
      hits: readonly ExistingSpan[];
      /** The span they use. */
      usedFrom: number;
      usedTo: number;
    }
  | { kind: 'other'; reason: string };

/** The patched fixtures a preview item would share addresses with. */
export function overlapsOfItem(
  item: PreviewItem,
  existing: readonly ExistingSpan[],
): ExistingSpan[] {
  if (item.universe === null || item.address === null || item.endAddress === null) return [];
  const { universe, address, endAddress } = item;
  return existing.filter(
    (e) => e.universe === universe && e.start <= endAddress && e.end >= address,
  );
}

/**
 * What is wrong with the planned addresses, if anything: the batch runs past address 512 (when
 * it may not continue in the next universe), or any of its fixtures would share an address with
 * one that is already patched, wherever in the range that happens.
 */
export function placementProblem(input: {
  preview: Preview;
  existing: readonly ExistingSpan[];
  count: number;
  footprint: number;
  gap: number;
  universe: number;
  address: number;
  wrap: boolean;
}): PlacementProblem | null {
  const { preview, existing, count, footprint, gap, universe, address, wrap } = input;
  if (!preview.ok) {
    if (!wrap && footprint > 0) {
      return {
        kind: 'overflow',
        needed: count * footprint + Math.max(0, count - 1) * gap,
        address,
        left: Math.max(0, DMX_MAX_ADDRESS - address + 1),
        universe,
      };
    }
    return { kind: 'other', reason: preview.reason };
  }
  const hitItems = preview.items.flatMap((item) => {
    const hits = overlapsOfItem(item, existing);
    return hits.length > 0 ? [{ item, hits }] : [];
  });
  const first = hitItems[0]?.item;
  if (!first || first.universe === null) return null;
  const inFirst = hitItems.filter((h) => h.item.universe === first.universe);
  const hits = [
    ...new Map(inFirst.flatMap((h) => h.hits).map((h) => [h.number, h] as const)).values(),
  ].sort((a, b) => a.number - b.number);
  return {
    kind: 'overlap',
    universe: first.universe,
    from: Math.min(...inFirst.map((h) => h.item.address ?? 1)),
    to: Math.max(...inFirst.map((h) => h.item.endAddress ?? 1)),
    hits,
    usedFrom: Math.min(...hits.map((h) => h.start)),
    usedTo: Math.max(...hits.map((h) => h.end)),
  };
}
