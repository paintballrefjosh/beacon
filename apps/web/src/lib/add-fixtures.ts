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
