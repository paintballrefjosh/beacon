import type { CuelistListItem } from '../api/program.js';

/** The venue house look lives in a cuelist numbered 1000 (SPEC §4.1) named "House". */
export const HOUSE_CUELIST_NUMBER = 1000;

export function isHouseCuelist(cuelist: Pick<CuelistListItem, 'number' | 'name'>): boolean {
  return cuelist.number === HOUSE_CUELIST_NUMBER || /^house\b/i.test(cuelist.name.trim());
}

/** The cuelists an Operator picks a service from: everything but the House cuelist, by number. */
export function serviceCandidates<T extends Pick<CuelistListItem, 'number' | 'name'>>(
  cuelists: readonly T[],
): T[] {
  const candidates = cuelists.filter((cuelist) => !isHouseCuelist(cuelist));
  return [...(candidates.length > 0 ? candidates : cuelists)].sort((a, b) => a.number - b.number);
}

/**
 * The service cuelist to show: the remembered choice if it still exists, else the focused
 * cuelist if it is a candidate, else the lowest-numbered candidate.
 */
export function pickServiceCuelist<T extends Pick<CuelistListItem, 'id' | 'number' | 'name'>>(
  cuelists: readonly T[],
  remembered: string | null,
  focused: string | null,
): T | null {
  const candidates = serviceCandidates(cuelists);
  const byId = (id: string | null) => candidates.find((cuelist) => cuelist.id === id);
  return byId(remembered) ?? byId(focused) ?? candidates[0] ?? null;
}

const STORAGE_PREFIX = 'beacon.service.cuelist.v1.';

/** The remembered service cuelist id of a user (per browser). */
export function loadServiceCuelist(
  userId: string,
  storage?: Pick<Storage, 'getItem'>,
): string | null {
  try {
    return (storage ?? globalThis.localStorage).getItem(STORAGE_PREFIX + userId);
  } catch {
    return null;
  }
}

export function saveServiceCuelist(
  userId: string,
  cuelistId: string,
  storage?: Pick<Storage, 'setItem'>,
): void {
  try {
    (storage ?? globalThis.localStorage).setItem(STORAGE_PREFIX + userId, cuelistId);
  } catch {
    // storage blocked: the choice just is not remembered
  }
}
