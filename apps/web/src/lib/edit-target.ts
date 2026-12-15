import { presetRefValues, resolveCuelist } from '@beacon/core';
import type {
  AttributeValue,
  AttributeValues,
  CuelistWithCues,
  FixtureValues,
  PresetSource,
} from '@beacon/core';

/**
 * Pure helpers of the edit target (SPEC §5.4): what the value controls show when a cue is the
 * target, and how the programmer commands the controls already send become `cue.setValues`.
 */

/** The cue fields the helpers read. */
type CueSource = Pick<CuelistWithCues, 'id' | 'unrecordedFixtures'> & {
  cues: CuelistWithCues['cues'];
};

/**
 * What a cue holds per fixture, as the value controls show it: a blocked cue's own values, a
 * tracking cue's values with the ones tracked from earlier cues folded in. `undefined` when the
 * cue is not in the cuelist.
 */
export function cueEditValues(
  cuelist: CueSource,
  cueId: string,
  presets?: PresetSource,
): FixtureValues | undefined {
  const index = cuelist.cues.findIndex((c) => c.id === cueId);
  if (index < 0) return undefined;
  const resolved = resolveCuelist(cuelist, { upTo: index, unrecorded: false, presets }).cues[index];
  if (!resolved) return undefined;
  const out: Record<string, AttributeValues> = {};
  for (const [fixtureId, entries] of Object.entries(resolved.look)) {
    const own: AttributeValues = {};
    for (const [key, entry] of Object.entries(entries)) own[key] = entry.value;
    if (Object.keys(own).length > 0) out[fixtureId] = own;
  }
  return out;
}

/** One `cue.setValues` call (without the cue id). */
export interface CueEditCall {
  fixtureIds: string[];
  set?: Record<string, AttributeValue>;
  release?: string[];
}

const HALF = new Set(['Pan', 'Tilt']);

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

/** The base of a relative change when the cue holds nothing: centre for pan/tilt, else 0. */
const defaultBase = (key: string): number => (HALF.has(key.split('.')[0] ?? key) ? 0.5 : 0);

function heldPresetValue(
  held: AttributeValues,
  attribute: string,
  fixtureId: string,
  presets: PresetSource,
): AttributeValue | undefined {
  let found: AttributeValue | undefined;
  for (const ref of Object.values(held)) {
    if (ref.kind === 'preset') {
      found = presetRefValues(ref, fixtureId, presets)[attribute] ?? found;
    }
  }
  return found;
}

/**
 * The cue edit for a programmer command the controls send (`programmer.setAttribute`,
 * `.setIntensity`, `.setColor`, `.applyPreset`), or `null` for a command that has no meaning
 * inside a cue. A relative change is turned into absolute values from what the cue shows
 * (fixtures with different values become separate calls).
 */
export function cueEditFromProgrammerCall(
  name: string,
  input: unknown,
  shown: FixtureValues | undefined,
  categoryOf: (presetId: string) => string | undefined = () => undefined,
  presets?: PresetSource,
): CueEditCall[] | null {
  const body = input as Record<string, unknown>;
  const fixtureIds = (body['fixtureIds'] ?? []) as string[];
  if (fixtureIds.length === 0) return null;
  switch (name) {
    case 'programmer.setIntensity':
      return [
        { fixtureIds, set: { Dimmer: { kind: 'raw', value: clamp01(body['level'] as number) } } },
      ];
    case 'programmer.setColor':
      return [
        {
          fixtureIds,
          set: { Color: { kind: 'color', color: body['color'] as never } },
        },
      ];
    case 'programmer.applyPreset': {
      // By reference, under the key the programmer uses: one reference per category.
      const presetId = body['presetId'] as string;
      const category = categoryOf(presetId);
      if (!category) return null;
      return [
        { fixtureIds, set: { [`Preset_${category}`]: { kind: 'preset', presetId } as never } },
      ];
    }
    case 'programmer.setAttribute': {
      const attribute = body['attribute'] as string;
      const value = body['value'] as AttributeValue | { kind: 'relative'; delta: number };
      if (value.kind !== 'relative') return [{ fixtureIds, set: { [attribute]: value } }];
      const byResult = new Map<number, string[]>();
      for (const id of fixtureIds) {
        const held = (shown as Record<string, AttributeValues | undefined> | undefined)?.[id];
        // A preset's value counts as the current one, so a nudge starts from what is shown.
        const given = presets && held ? heldPresetValue(held, attribute, id, presets) : undefined;
        const own = held?.[attribute] ?? given;
        const base = own?.kind === 'raw' ? own.value : defaultBase(attribute);
        const next = clamp01(base + value.delta);
        byResult.set(next, [...(byResult.get(next) ?? []), id]);
      }
      return [...byResult].map(([next, ids]) => ({
        fixtureIds: ids,
        set: { [attribute]: { kind: 'raw' as const, value: next } },
      }));
    }
    default:
      return null;
  }
}

/**
 * Calls made in the same moment become as few `cue.setValues` as possible: those for the same
 * fixtures are merged (a later value of an attribute wins, releases are added up). A pan/tilt
 * pad sends two commands per move; merged they are one cue edit, so one gesture stays one undo step.
 */
export function mergeCueEditCalls(calls: readonly CueEditCall[]): CueEditCall[] {
  const merged = new Map<string, CueEditCall>();
  for (const call of calls) {
    const key = [...call.fixtureIds].sort().join(',');
    const into = merged.get(key);
    if (!into) {
      merged.set(key, {
        fixtureIds: [...call.fixtureIds],
        ...(call.set ? { set: { ...call.set } } : {}),
        ...(call.release ? { release: [...call.release] } : {}),
      });
      continue;
    }
    if (call.set) into.set = { ...into.set, ...call.set };
    if (call.release) into.release = [...new Set([...(into.release ?? []), ...call.release])];
  }
  return [...merged.values()];
}
