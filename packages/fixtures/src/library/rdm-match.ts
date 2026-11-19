import { normalizeForSearch } from './library.js';
import type { FixtureLibrary } from './library.js';
import type { LibraryIndexEntry } from './types.js';

/**
 * What RDM tells us about a device (SPEC §8.3). Structurally compatible with the `RdmDevice` the
 * `@beacon/protocols` controller produces, so a discovered device can be passed straight in.
 */
export interface RdmDeviceDescriptor {
  /** ESTA manufacturer id (the UID's manufacturer part). */
  manufacturerId: number;
  /** DEVICE_INFO model id. */
  modelId: number;
  /** MANUFACTURER_LABEL, used for the by-name fallback only. */
  manufacturer?: string | undefined;
  /** DEVICE_MODEL_DESCRIPTION, used for the by-name fallback only. */
  model?: string | undefined;
  /** DMX footprint of the current personality. */
  footprint?: number | undefined;
  personality?:
    | {
        /** 1-based current personality. */
        current?: number | undefined;
        count?: number | undefined;
        /** Description of the current personality (DMX_PERSONALITY_DESCRIPTION). */
        description?: string | undefined;
        /** All personalities, when they were read. */
        descriptions?:
          | readonly { index: number; footprint?: number | undefined; description: string }[]
          | undefined;
      }
    | undefined;
}

/** How a mode was picked, strongest first. */
export type RdmModeConfidence =
  /** Personality description equals the mode name and the footprint agrees. */
  | 'name'
  /** The mode's RDM personality index (OFL `rdmPersonalityIndex`) is the current personality. */
  | 'personality-index'
  /** The only mode with this footprint. */
  | 'footprint'
  /** The profile has a single mode. */
  | 'only-mode';

export interface RdmModeMatch {
  /** Index into the entry's `modes`. */
  index: number;
  name: string;
  footprint: number;
  confidence: RdmModeConfidence;
}

export interface RdmProfileMatch {
  entry: LibraryIndexEntry;
  /** `rdm-id`: manufacturer and model id match exactly. `name`: a text search of the labels. */
  matchedBy: 'rdm-id' | 'name';
  /** The mode that corresponds to the device's current personality, when it can be told. */
  mode?: RdmModeMatch;
  /** Modes still possible when `mode` is ambiguous (same footprint); empty if none fits. */
  candidateModes: RdmModeMatch[];
}

function currentDescription(device: RdmDeviceDescriptor): string | undefined {
  const p = device.personality;
  if (!p) return undefined;
  if (p.description) return p.description;
  return p.descriptions?.find((d) => d.index === p.current)?.description;
}

function currentFootprint(device: RdmDeviceDescriptor): number | undefined {
  if (device.footprint !== undefined) return device.footprint;
  const p = device.personality;
  return p?.descriptions?.find((d) => d.index === p.current)?.footprint;
}

/** 3: same text, 2: one contains the other (at least 3 characters), 0: unrelated. */
function nameScore(modeName: string, description: string): number {
  // Compare without spaces: "16 ch" and "16ch" are the same mode.
  const a = normalizeForSearch(modeName).replace(/ /g, '');
  const b = normalizeForSearch(description).replace(/ /g, '');
  if (a === '' || b === '') return 0;
  if (a === b) return 3;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 3 && long.includes(short) ? 2 : 0;
}

function pickMode(
  entry: LibraryIndexEntry,
  device: RdmDeviceDescriptor,
): { mode?: RdmModeMatch; candidateModes: RdmModeMatch[] } {
  const footprint = currentFootprint(device);
  const description = currentDescription(device);
  const current = device.personality?.current;

  const modes = entry.modes.map((m, index) => ({ index, ...m }));
  const fitting = footprint === undefined ? modes : modes.filter((m) => m.footprint === footprint);
  const toMatch = (m: (typeof modes)[number], confidence: RdmModeConfidence): RdmModeMatch => ({
    index: m.index,
    name: m.name,
    footprint: m.footprint,
    confidence,
  });
  if (fitting.length === 0) return { candidateModes: [] };

  const candidateModes = fitting.map((m) => toMatch(m, 'footprint'));
  if (entry.modes.length === 1) {
    const only = fitting[0];
    return only ? { mode: toMatch(only, 'only-mode'), candidateModes } : { candidateModes };
  }

  if (description !== undefined) {
    const scored = fitting
      .map((m) => ({ m, s: nameScore(m.name, description) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s);
    const best = scored[0];
    if (best && (scored.length === 1 || best.s > (scored[1]?.s ?? 0))) {
      return { mode: toMatch(best.m, 'name'), candidateModes };
    }
  }

  if (current !== undefined) {
    const byIndex = fitting.filter((m) => m.rdmPersonality === current);
    const only = byIndex[0];
    if (byIndex.length === 1 && only)
      return { mode: toMatch(only, 'personality-index'), candidateModes };
  }

  const only = fitting[0];
  if (fitting.length === 1 && only && footprint !== undefined) {
    return { mode: toMatch(only, 'footprint'), candidateModes };
  }
  return { candidateModes };
}

const CONFIDENCE_RANK: Record<RdmModeConfidence, number> = {
  name: 5,
  'personality-index': 4,
  'only-mode': 3,
  footprint: 2,
};

/**
 * Find library profiles for a discovered RDM device (SPEC §8.3): entries whose RDM manufacturer
 * and model id match, each with the mode matching the device's current personality (by
 * personality description, OFL personality index or footprint). When nothing matches by id and
 * the device reports labels, falls back to a text search of manufacturer + model.
 *
 * Best matches first: a decided mode beats an ambiguous one, and id matches beat name matches.
 */
export function matchRdmDevice(
  device: RdmDeviceDescriptor,
  library: Pick<FixtureLibrary, 'matchRdm' | 'search'>,
): RdmProfileMatch[] {
  const byId = library.matchRdm(device.manufacturerId, device.modelId);
  const found: { entry: LibraryIndexEntry; matchedBy: RdmProfileMatch['matchedBy'] }[] = byId.map(
    (entry) => ({ entry, matchedBy: 'rdm-id' }),
  );
  if (found.length === 0 && device.manufacturer && device.model) {
    for (const entry of library.search(`${device.manufacturer} ${device.model}`, { limit: 3 })) {
      found.push({ entry, matchedBy: 'name' });
    }
  }

  const matches = found.map(({ entry, matchedBy }, order) => {
    const picked = pickMode(entry, device);
    const match: RdmProfileMatch = { entry, matchedBy, candidateModes: picked.candidateModes };
    if (picked.mode) match.mode = picked.mode;
    return { match, order };
  });
  matches.sort((a, b) => {
    const by = (a.match.matchedBy === 'rdm-id' ? 0 : 1) - (b.match.matchedBy === 'rdm-id' ? 0 : 1);
    if (by !== 0) return by;
    const rank = (x: RdmProfileMatch): number => (x.mode ? CONFIDENCE_RANK[x.mode.confidence] : 0);
    return rank(b.match) - rank(a.match) || a.order - b.order;
  });
  return matches.map((m) => m.match);
}
