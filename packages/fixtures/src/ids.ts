import { newId } from '@beacon/core';
import type { FixtureModeId, FixtureProfileId } from '@beacon/core';

/**
 * Deterministic UUID-shaped id (version 7 / RFC 9562 variant bits) derived from a seed string.
 * Used by the bundled library so that regenerating it yields the same profile and mode ids.
 * Pure TypeScript (no `node:crypto`): a 128-bit mix of four independently seeded 32-bit hashes.
 */
export function stableId(seed: string): string {
  const h = [0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f];
  for (let i = 0; i < seed.length; i++) {
    const c = seed.charCodeAt(i);
    for (let k = 0; k < 4; k++) {
      let v = h[k] ?? 0;
      v = Math.imul(v ^ c, 0x01000193 + k * 2);
      v ^= v >>> 15;
      v = Math.imul(v, 0x85ebca6b);
      v ^= v >>> 13;
      h[k] = v >>> 0;
    }
  }
  // final avalanche, cross-mixing the lanes
  for (let round = 0; round < 2; round++) {
    for (let k = 0; k < 4; k++) {
      let v = (h[k] ?? 0) ^ (h[(k + 1) % 4] ?? 0);
      v = Math.imul(v ^ (v >>> 16), 0x7feb352d);
      v = Math.imul(v ^ (v >>> 15), 0x846ca68b);
      h[k] = (v ^ (v >>> 16)) >>> 0;
    }
  }
  const hex = h.map((v) => v.toString(16).padStart(8, '0')).join('');
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
  return uuid;
}

/** Hands out ids for one imported profile: random by default, stable when a seed is given. */
export class IdSource {
  private readonly seed: string | undefined;

  constructor(seed?: string) {
    this.seed = seed;
  }

  profile(): FixtureProfileId {
    return (this.seed === undefined ? newId() : stableId(this.seed)) as FixtureProfileId;
  }

  mode(index: number, name: string): FixtureModeId {
    return (
      this.seed === undefined ? newId() : stableId(`${this.seed}#mode${index}:${name}`)
    ) as FixtureModeId;
  }
}
