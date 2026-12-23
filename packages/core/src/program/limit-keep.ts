import { parseAttributeKey } from '../attributes.js';
import { PRESET_FAMILIES, sortFamilies } from '../schemas/index.js';
import type { AttributeValue, AttributeValues, PresetFamily } from '../schemas/index.js';
import type { FixtureColorModel } from './color.js';
import { resolveColorChannels } from './color.js';
import { shownValues } from './limits.js';
import { presetRefValues, refGives, unlinkPresets, valueFamily } from './preset-link.js';
import type { PresetSource } from './preset-link.js';

/**
 * Leaving part of a change undone (docs/design/limits.md §4). A color or function that is not
 * allowed has no nearest allowed value, so the fixture keeps what it had there, linked to the
 * preset that gave it, while the rest of the change goes through.
 */

export interface KeepInput {
  fixtureId: string;
  /** The fixture's own values after the change, and before it. */
  next: AttributeValues;
  before: AttributeValues;
  /** The attribute keys to leave as they were. A color is kept as a whole. */
  keys: readonly string[];
  source: PresetSource;
  colorModel: FixtureColorModel;
}

const familyOfKey = (key: string): PresetFamily => valueFamily(key, { kind: 'raw', value: 0 });

const equal = (a: ReadonlyMap<string, AttributeValue>, b: ReadonlyMap<string, AttributeValue>) =>
  a.size === b.size && [...a].every(([k, v]) => JSON.stringify(v) === JSON.stringify(b.get(k)));

/** The fixture's own values with `keys` as they were before the change. */
export function keepValues(input: KeepInput): AttributeValues {
  const { fixtureId, next, before, source } = input;
  const named = new Set(input.keys);
  const color = input.keys.some((key) => familyOfKey(key) === 'Color');
  const kept = (key: string, value: AttributeValue): boolean =>
    named.has(key) || (color && valueFamily(key, value) === 'Color');
  const families = new Set(input.keys.map(familyOfKey));
  const show = (values: AttributeValues, only?: PresetFamily) =>
    new Map(
      [...shownValues(fixtureId, values, source)].flatMap(([key, { value }]) =>
        only === undefined || valueFamily(key, value) === only ? [[key, value] as const] : [],
      ),
    );
  const colorChannels = (value: Extract<AttributeValue, { kind: 'color' }>, key: string) =>
    Object.fromEntries(
      Object.entries(
        resolveColorChannels(value.color, input.colorModel, parseAttributeKey(key).cell),
      ).map(([name, level]) => [name, { kind: 'raw' as const, value: level }]),
    );

  // From values of its own, so that single ones can be put back.
  const flat = unlinkPresets({
    fixtureId,
    own: next,
    touched: families,
    mode: 'type',
    source,
    colorChannels,
  }).own;
  const out: AttributeValues = {};
  for (const [key, value] of Object.entries(flat)) {
    if (value.kind === 'preset' || !kept(key, value)) out[key] = value;
  }
  const was = show(before);
  for (const [key, value] of was) if (kept(key, value)) out[key] = value;
  // Nothing else changed: links and what is tracked stay just as they were.
  if (equal(show(out), was)) return before;
  // A preset tracked from an earlier cue, from which this change unlinked the fixture.
  for (const [key, ref] of Object.entries(next)) {
    if (ref.kind !== 'preset' || before[key] || !ref.except) continue;
    for (const family of families) {
      if (refGives(ref, family)) continue;
      const rest = ref.except.filter((f) => f !== family);
      for (const [k, value] of Object.entries(
        presetRefValues({ ...ref, except: rest }, fixtureId, source),
      )) {
        if (kept(k, value) && !(k in out)) out[k] = value;
      }
    }
  }
  // Follow the preset again for a kind of value that is just as it was.
  for (const family of families) {
    if (!equal(show(out, family), show(before, family))) continue;
    for (const [key, ref] of Object.entries(before)) {
      if (ref.kind !== 'preset') continue;
      const gives = Object.entries(presetRefValues(ref, fixtureId, source)).filter(
        ([k, v]) => valueFamily(k, v) === family,
      );
      if (gives.length === 0) continue;
      const now = out[key];
      if (now && (now.kind !== 'preset' || now.presetId !== ref.presetId)) continue;
      const except = now?.except ?? PRESET_FAMILIES;
      const left = sortFamilies(except.filter((f) => f !== family));
      const { except: _old, ...bare } = ref;
      out[key] = left.length > 0 ? { ...bare, except: left } : bare;
      for (const [k] of gives) if (!before[k]) delete out[k];
    }
  }
  return out;
}
