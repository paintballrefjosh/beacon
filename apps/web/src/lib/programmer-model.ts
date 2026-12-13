import { attributeCategory, parseAttributeKey } from '@beacon/core';
import type {
  AttributeCategory,
  AttributeValue,
  Capability,
  ChannelDef,
  Fixture,
  FixtureProfile,
  FixtureValues,
  ProgrammerMode,
} from '@beacon/core';

// What the programmer panel can offer for a selection, worked out from the profiles of the
// selected fixtures (SPEC §4.2, §10.2): only controls that at least one selected fixture has.

/** Attributes the panel draws with dedicated controls (not as generic attribute rows). */
const RGB = ['ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'] as const;
const WHITE_EMITTERS = ['ColorAdd_W', 'ColorAdd_WW', 'ColorAdd_CW'] as const;
const CMY = ['ColorSub_C', 'ColorSub_M', 'ColorSub_Y'] as const;
const COLOR_WHEELS = ['Color1', 'Color2', 'Color3'] as const;
const SPECIAL = new Set<string>([
  'Dimmer',
  'Pan',
  'Tilt',
  ...RGB,
  ...WHITE_EMITTERS,
  ...CMY,
  ...COLOR_WHEELS,
]);

/** One color wheel with the slots the selected fixtures offer (from the profile). */
export interface WheelControl {
  attribute: string;
  slots: WheelSlotChoice[];
}

export interface WheelSlotChoice {
  /** Capability id to send (`kind: 'capability'`). */
  capabilityId: string;
  name: string;
  /** `#rrggbb` when the profile gives the slot a color. */
  color: string | null;
}

/** A generic attribute row: a raw fader and/or capability buttons. */
export interface AttributeControl {
  attribute: string;
  /** The channel's own name when it has one (`Strobe`, `Gobo wheel`), else the attribute. */
  label: string;
  category: AttributeCategory;
  capabilities: Capability[];
  /** Fixtures (selected) that have the attribute. */
  fixtureIds: string[];
}

export interface ProgrammerLayout {
  /** Selected fixtures that still exist, in selection order. */
  fixtures: Fixture[];
  intensity: { fixtureIds: string[] } | null;
  color: {
    rgb: boolean;
    cmy: boolean;
    white: boolean;
    wheels: WheelControl[];
    /** Other color attributes (CTO, tint, ...) as generic rows. */
    extras: AttributeControl[];
    fixtureIds: string[];
  } | null;
  position: { pan: string[]; tilt: string[]; extras: AttributeControl[] } | null;
  beam: AttributeControl[];
  control: AttributeControl[];
}

function channelsOf(fixture: Fixture, profile: FixtureProfile | undefined): ChannelDef[] {
  return profile?.modes.find((m) => m.id === fixture.modeId)?.channels ?? [];
}

/** Work out which controls a selection supports. Unknown fixtures and profiles are skipped. */
export function deriveLayout(
  selection: readonly string[],
  fixtureById: ReadonlyMap<string, Fixture>,
  profileById: ReadonlyMap<string, FixtureProfile>,
): ProgrammerLayout {
  const fixtures: Fixture[] = [];
  for (const id of selection) {
    const fixture = fixtureById.get(id);
    if (fixture) fixtures.push(fixture);
  }

  const hasAttribute = new Map<string, Set<string>>();
  const channelFor = new Map<string, ChannelDef>();
  const capabilities = new Map<string, Map<string, Capability>>();
  const wheelSlots = new Map<string, Map<string, WheelSlotChoice>>();

  for (const fixture of fixtures) {
    const profile = profileById.get(fixture.profileId);
    for (const channel of channelsOf(fixture, profile)) {
      const name = channel.attribute;
      let ids = hasAttribute.get(name);
      if (!ids) {
        ids = new Set<string>();
        hasAttribute.set(name, ids);
      }
      ids.add(fixture.id);
      if (!channelFor.has(name)) channelFor.set(name, channel);
      for (const capability of channel.capabilities ?? []) {
        let byId = capabilities.get(name);
        if (!byId) {
          byId = new Map<string, Capability>();
          capabilities.set(name, byId);
        }
        if (!byId.has(capability.id)) byId.set(capability.id, capability);
        if ((COLOR_WHEELS as readonly string[]).includes(name)) {
          let slots = wheelSlots.get(name);
          if (!slots) {
            slots = new Map<string, WheelSlotChoice>();
            wheelSlots.set(name, slots);
          }
          if (!slots.has(capability.id)) {
            slots.set(capability.id, {
              capabilityId: capability.id,
              name: capability.name,
              color: slotColor(profile, capability),
            });
          }
        }
      }
    }
  }

  const idsOf = (...names: readonly string[]): string[] => {
    const out = new Set<string>();
    for (const name of names) for (const id of hasAttribute.get(name) ?? []) out.add(id);
    return fixtures.filter((f) => out.has(f.id)).map((f) => f.id);
  };

  const control = (attribute: string): AttributeControl => {
    const channel = channelFor.get(attribute);
    return {
      attribute,
      label: channel?.name ?? attribute,
      category: attributeCategory(attribute),
      capabilities: [...(capabilities.get(attribute)?.values() ?? [])],
      fixtureIds: idsOf(attribute),
    };
  };
  const others = [...hasAttribute.keys()]
    .filter((name) => !SPECIAL.has(name))
    .map(control)
    .sort((a, b) => a.attribute.localeCompare(b.attribute));

  const rgb = idsOf(...RGB).length > 0;
  const cmy = idsOf(...CMY).length > 0;
  const white = idsOf(...WHITE_EMITTERS).length > 0;
  const wheels = COLOR_WHEELS.filter((name) => hasAttribute.has(name)).map<WheelControl>(
    (name) => ({
      attribute: name,
      slots: [...(wheelSlots.get(name)?.values() ?? [])],
    }),
  );
  const colorExtras = others.filter((c) => c.category === 'Color');
  const colorIds = idsOf(...RGB, ...WHITE_EMITTERS, ...CMY, ...COLOR_WHEELS);
  const pan = idsOf('Pan');
  const tilt = idsOf('Tilt');
  const positionExtras = others.filter((c) => c.category === 'Position');
  const intensity = idsOf('Dimmer');

  return {
    fixtures,
    intensity: intensity.length > 0 ? { fixtureIds: intensity } : null,
    color:
      rgb || cmy || white || wheels.length > 0 || colorExtras.length > 0
        ? { rgb, cmy, white, wheels, extras: colorExtras, fixtureIds: colorIds }
        : null,
    position:
      pan.length > 0 || tilt.length > 0 || positionExtras.length > 0
        ? { pan, tilt, extras: positionExtras }
        : null,
    beam: others.filter((c) => c.category === 'Beam'),
    control: others.filter((c) => c.category === 'Control'),
  };
}

function slotColor(profile: FixtureProfile | undefined, capability: Capability): string | null {
  if (!profile?.wheels || capability.wheelId === undefined || capability.slotIndex === undefined) {
    return null;
  }
  const wheel = profile.wheels.find((w) => w.id === capability.wheelId);
  return wheel?.slots[capability.slotIndex]?.color ?? null;
}

// ---- programmed values ------------------------------------------------------------------------

type ValuesByFixture = Record<string, Record<string, AttributeValue> | undefined>;

/** `FixtureValues` keyed by plain strings (its keys are branded fixture ids). */
const byFixture = (values: FixtureValues): ValuesByFixture => values;

/** Every value of `attribute` (any cell) the programmer holds for the fixtures, in fixture order. */
export function programmedValues(
  values: FixtureValues | undefined,
  fixtureIds: readonly string[],
  attributes: readonly string[],
): AttributeValue[] {
  const out: AttributeValue[] = [];
  if (!values) return out;
  const wanted = new Set(attributes);
  for (const id of fixtureIds) {
    const own = byFixture(values)[id];
    if (!own) continue;
    for (const [key, value] of Object.entries(own)) {
      if (wanted.has(parseAttributeKey(key).attribute)) out.push(value);
    }
  }
  return out;
}

/** The set of attribute names (cells folded) the programmer holds for the fixtures. */
export function programmedAttributes(
  values: FixtureValues | undefined,
  fixtureIds: readonly string[],
): Set<string> {
  const out = new Set<string>();
  if (!values) return out;
  for (const id of fixtureIds) {
    for (const key of Object.keys(byFixture(values)[id] ?? {}))
      out.add(parseAttributeKey(key).attribute);
  }
  return out;
}

export type RawSummary = { kind: 'none' } | { kind: 'value'; value: number; mixed: boolean };

/** The raw level of an attribute across the selection: none, one value, or a mixed average. */
export function summarizeRaw(values: readonly AttributeValue[]): RawSummary {
  const raws = values.flatMap((v) => (v.kind === 'raw' ? [v.value] : []));
  if (raws.length === 0) return { kind: 'none' };
  const first = raws[0] ?? 0;
  const mixed = raws.some((r) => Math.abs(r - first) > 0.0005);
  const mean = raws.reduce((a, b) => a + b, 0) / raws.length;
  return { kind: 'value', value: mixed ? mean : first, mixed };
}

/** A value the programmer would send for a raw level: clamped to 0..1. */
export const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

export const percent = (level: number): number => Math.round(clamp01(level) * 100);

/**
 * `programmer.setAttribute` calls that rebuild the programmer WITHOUT `attributes`: used to
 * release single attributes (the server only has "clear everything"). Values with the same
 * attribute key and value are grouped into one call for all their fixtures.
 */
export function remainingProgrammerCalls(
  values: FixtureValues,
  release: ReadonlySet<string>,
  fixtureIds?: ReadonlySet<string>,
): { fixtureIds: string[]; attribute: string; value: AttributeValue }[] {
  const groups = new Map<
    string,
    { fixtureIds: string[]; attribute: string; value: AttributeValue }
  >();
  for (const [fixtureId, own] of Object.entries(byFixture(values))) {
    if (!own) continue;
    for (const [key, value] of Object.entries(own)) {
      const releasing =
        release.has(parseAttributeKey(key).attribute) &&
        (fixtureIds === undefined || fixtureIds.has(fixtureId));
      if (releasing) continue;
      const id = `${key}\u0000${JSON.stringify(value)}`;
      const group = groups.get(id);
      if (group) group.fixtureIds.push(fixtureId);
      else groups.set(id, { fixtureIds: [fixtureId], attribute: key, value });
    }
  }
  return [...groups.values()];
}

/** Do the two programmer modes allow editing live? (Highlight only has an effect live.) */
export const isBlind = (mode: ProgrammerMode | undefined): boolean => mode === 'blind';

/**
 * The color attributes (cells folded) held for the fixtures: every channel of the Color
 * category and the `Color` key of older color values, so Release takes the whole color out.
 */
export function heldColorAttributes(
  values: FixtureValues | undefined,
  fixtureIds: readonly string[],
): string[] {
  return [...programmedAttributes(values, fixtureIds)].filter(
    (attribute) => attributeCategory(attribute) === 'Color',
  );
}

/**
 * What Fixture Controls shows, greyed out, while nothing is selected: every kind of control a
 * fixture can have, so the panel reads the same before and after a selection. `labels` names the
 * beam rows.
 */
export function placeholderLayout(labels: Readonly<Record<string, string>>): ProgrammerLayout {
  const ids = ['placeholder'];
  const row = (attribute: string): AttributeControl => ({
    attribute,
    label: labels[attribute] ?? attribute,
    category: 'Beam',
    capabilities: [],
    fixtureIds: ids,
  });
  return {
    fixtures: [],
    intensity: { fixtureIds: ids },
    color: { rgb: true, cmy: false, white: true, wheels: [], extras: [], fixtureIds: ids },
    position: { pan: ids, tilt: ids, extras: [] },
    beam: ['Zoom', 'Focus', 'Iris', 'Strobe'].map(row),
    control: [],
  };
}
