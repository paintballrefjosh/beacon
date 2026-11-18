import { attributeCategory, formatAttributeKey } from '../attributes.js';
import type { AttributeCategory } from '../attributes.js';
import type { ChannelDef, Fixture, FixtureProfile } from '../schemas/index.js';
import { buildColorModel, NO_COLOR_MODEL } from './color.js';
import type { FixtureColorModel } from './color.js';
import type { Diagnostic } from './diagnostics.js';
import { DIMMER_CURVE_IDS } from './types.js';
import type { ProgramSlot } from './types.js';

/**
 * Slot layout: one {@link ProgramSlot} per ChannelDef of each fixture's mode (SPEC §4.2, §5).
 *
 * Rules:
 * - Slots are emitted fixture by fixture in input order, channels sorted by DMX offset, with a
 *   fixture's virtual dimmer (if any) last. The layout is deterministic for a given input.
 * - Key: `${fixtureId}/${attrKey}`, where attrKey carries `.cell` for celled channels.
 * - **Unpatched** fixtures still get slots (universe 0, address 0) so Preview works; the engine
 *   does not output slots with universe 0.
 * - **Intensity**: category `Intensity` (`Dimmer*`). Intensity slots get the fixture's dimmer
 *   curve.
 * - **Snap** (never crossfaded, SPEC §5.3), any of:
 *   1. category `Control` (Reset, Macro, LampControl, Control1..), except `DisplayIntensity`;
 *   2. wheel selectors: `ColorN`, `GoboN`, `PrismN`, `AnimationWheelN`, `ColorEffectsN`
 *      (not their `...Pos`/`...WheelIndex`/`...WheelSpin` companions, which are continuous);
 *   3. any other non-intensity channel whose capabilities are all discrete: every capability
 *      is a wheel slot (`wheelId`) or of kind `slot`, `open`, `closed`, `macro` or `reset`.
 * - **Invert**: `Pan` with `invertPan`, `Tilt` with `invertTilt`; follows the attribute.
 * - **swapPanTilt**: the Pan and Tilt attributes (per cell) trade the DMX channel they drive
 *   (universe/address/resolution/default); keys, invert and capabilities stay with the
 *   attribute. Only done when both exist for a cell.
 * - **Pan/tilt offset** (`panOffsetDeg`/`tiltOffsetDeg`): `slot.offset` is the offset in
 *   degrees divided by the range in degrees of the DMX channel the attribute drives
 *   (`profile.physical.panRangeDeg`/`tiltRangeDeg`), clamped to -1..1; with `swapPanTilt` the
 *   Pan attribute drives the tilt channel, so its offset is converted with `tiltRangeDeg` (and
 *   vice versa). The engine adds it before clamping and inverting (see `ProgramSlot.offset`).
 *   A non-zero offset whose range is unknown is ignored (`offset` 0) with a warning. Every
 *   cell of a multi-cell fixture gets the same offset. All other slots have offset 0.
 * - **Virtual dimmer**: a fixture with any `ColorAdd_*` channel and no `Dimmer` channel at all
 *   gets one virtual `Dimmer` slot (universe 0, address 0, default 0, intensity) and every
 *   `ColorAdd_*` slot of the fixture is `scaledBy` it. One per fixture even for multi-cell
 *   fixtures (a cell-scoped `Dimmer.N` value still resolves to it, as a bare `Dimmer`).
 */

/** Lookup tables over a slot layout. All lookups return empty results for unknown ids. */
export interface SlotIndex {
  hasFixture(fixtureId: string): boolean;
  /** All slot indexes of a fixture, in layout order. */
  fixtureSlots(fixtureId: string): readonly number[];
  /**
   * Slots addressed by an attribute key. A bare key (`ColorAdd_R`) returns the slots of every
   * cell that has the attribute; `ColorAdd_R.3` only cell 3.
   */
  slotsForKey(fixtureId: string, attrKey: string): readonly number[];
  /** The one slot whose own attribute key is exactly `attrKey`, or -1. */
  slotByKey(fixtureId: string, attrKey: string): number;
  /** Intensity slots of a fixture (real and virtual dimmers). */
  intensitySlots(fixtureId: string): readonly number[];
  /** Slot index for a full slot key (`${fixtureId}/${attrKey}`), or -1. */
  indexOfKey(slotKey: string): number;
  /** The profile channel behind a slot; undefined for virtual slots. */
  channelOf(slotIndex: number): ChannelDef | undefined;
  /** Cell of a slot, or -1 when the channel has none. */
  cellOf(slotIndex: number): number;
  /** Colour capability of a fixture. */
  colorModel(fixtureId: string): FixtureColorModel;
}

export interface SlotLayout {
  slots: ProgramSlot[];
  index: SlotIndex;
  diagnostics: Diagnostic[];
}

interface FixtureEntry {
  all: number[];
  byKey: Map<string, number[]>;
  exact: Map<string, number>;
  intensity: number[];
  colorModel: FixtureColorModel;
}

const EMPTY: readonly number[] = [];

class SlotIndexImpl implements SlotIndex {
  readonly fixtures = new Map<string, FixtureEntry>();
  readonly keys = new Map<string, number>();
  readonly channels: (ChannelDef | undefined)[] = [];
  readonly cells: number[] = [];

  hasFixture(fixtureId: string): boolean {
    return this.fixtures.has(fixtureId);
  }
  fixtureSlots(fixtureId: string): readonly number[] {
    return this.fixtures.get(fixtureId)?.all ?? EMPTY;
  }
  slotsForKey(fixtureId: string, attrKey: string): readonly number[] {
    return this.fixtures.get(fixtureId)?.byKey.get(attrKey) ?? EMPTY;
  }
  slotByKey(fixtureId: string, attrKey: string): number {
    return this.fixtures.get(fixtureId)?.exact.get(attrKey) ?? -1;
  }
  intensitySlots(fixtureId: string): readonly number[] {
    return this.fixtures.get(fixtureId)?.intensity ?? EMPTY;
  }
  indexOfKey(slotKey: string): number {
    return this.keys.get(slotKey) ?? -1;
  }
  channelOf(slotIndex: number): ChannelDef | undefined {
    return this.channels[slotIndex];
  }
  cellOf(slotIndex: number): number {
    return this.cells[slotIndex] ?? -1;
  }
  colorModel(fixtureId: string): FixtureColorModel {
    return this.fixtures.get(fixtureId)?.colorModel ?? NO_COLOR_MODEL;
  }
}

const WHEEL_SELECTOR = /^(Color|Gobo|Prism|AnimationWheel|ColorEffects)\d+$/;
const DISCRETE_KINDS = new Set(['slot', 'open', 'closed', 'macro', 'reset']);

/** Whether a channel is a discrete (snapping) control. See the module notes for the rule. */
export function isSnapChannel(channel: ChannelDef, category: AttributeCategory): boolean {
  if (category === 'Intensity') return false;
  if (category === 'Control') return channel.attribute !== 'DisplayIntensity';
  if (WHEEL_SELECTOR.test(channel.attribute)) return true;
  const caps = channel.capabilities;
  if (!caps || caps.length === 0) return false;
  return caps.every((c) => c.wheelId !== undefined || DISCRETE_KINDS.has(c.kind));
}

/**
 * Build the slot layout for all fixtures. Fixtures whose profile or mode is missing are
 * skipped and reported in `diagnostics`.
 */
export function buildSlotLayout(
  fixtures: readonly Fixture[],
  profiles: ReadonlyMap<string, FixtureProfile> | readonly FixtureProfile[],
): SlotLayout {
  const profileMap: ReadonlyMap<string, FixtureProfile> =
    profiles instanceof Map
      ? (profiles as ReadonlyMap<string, FixtureProfile>)
      : toMap(profiles as readonly FixtureProfile[]);
  const slots: ProgramSlot[] = [];
  const index = new SlotIndexImpl();
  const diagnostics: Diagnostic[] = [];

  for (const fixture of fixtures) {
    const profile = profileMap.get(fixture.profileId);
    if (!profile) {
      diagnostics.push({
        level: 'error',
        message: `Fixture "${fixture.name}" references a missing profile`,
        ref: { fixtureId: fixture.id },
      });
      continue;
    }
    const mode = profile.modes.find((m) => m.id === fixture.modeId);
    if (!mode) {
      diagnostics.push({
        level: 'error',
        message: `Fixture "${fixture.name}" references a missing mode of ${profile.model}`,
        ref: { fixtureId: fixture.id },
      });
      continue;
    }
    if (index.fixtures.has(fixture.id)) {
      diagnostics.push({
        level: 'error',
        message: `Duplicate fixture id ${fixture.id}`,
        ref: { fixtureId: fixture.id },
      });
      continue;
    }

    const channels = [...mode.channels].sort((a, b) => a.offset - b.offset);
    const base = slots.length;
    const entry: FixtureEntry = {
      all: [],
      byKey: new Map(),
      exact: new Map(),
      intensity: [],
      colorModel: buildColorModel(profile, channels),
    };
    const local: ProgramSlot[] = [];
    const localChannels: (ChannelDef | undefined)[] = [];
    const hasDimmer = channels.some((c) => c.attribute === 'Dimmer');
    const hasEmitters = channels.some((c) => c.attribute.startsWith('ColorAdd_'));
    const virtualDimmer = hasEmitters && !hasDimmer;

    for (const channel of channels) {
      const attrKey = formatAttributeKey(channel.attribute, channel.cell);
      if (entry.exact.has(attrKey)) {
        diagnostics.push({
          level: 'warning',
          message: `Fixture "${fixture.name}": duplicate attribute ${attrKey} in mode "${mode.name}" ignored`,
          ref: { fixtureId: fixture.id },
        });
        continue;
      }
      const category = attributeCategory(channel.attribute);
      const intensity = category === 'Intensity';
      const patch = fixture.patch;
      const slot: ProgramSlot = {
        key: `${fixture.id}/${attrKey}`,
        fixtureId: fixture.id,
        attribute: attrKey,
        category,
        universe: patch ? patch.universe : 0,
        address: patch ? patch.address + channel.offset : 0,
        resolution: channel.resolution,
        default: channel.default,
        intensity,
        snap: isSnapChannel(channel, category),
        invert:
          (channel.attribute === 'Pan' && fixture.invertPan) ||
          (channel.attribute === 'Tilt' && fixture.invertTilt),
        offset: 0,
        curve: intensity ? DIMMER_CURVE_IDS[fixture.dimmerCurve] : 0,
        scaledBy: -1,
      };
      entry.exact.set(attrKey, base + local.length);
      local.push(slot);
      localChannels.push(channel);
    }

    const swapped = fixture.swapPanTilt ? swapPanTilt(local) : new Set<ProgramSlot>();
    applyPanTiltOffsets(fixture, profile, local, swapped, diagnostics);

    if (virtualDimmer) {
      const vIndex = base + local.length;
      for (const slot of local) {
        if (slot.attribute.startsWith('ColorAdd_')) slot.scaledBy = vIndex;
      }
      local.push({
        key: `${fixture.id}/Dimmer`,
        fixtureId: fixture.id,
        attribute: 'Dimmer',
        category: 'Intensity',
        universe: 0,
        address: 0,
        resolution: 8,
        default: 0,
        intensity: true,
        snap: false,
        invert: false,
        offset: 0,
        curve: DIMMER_CURVE_IDS[fixture.dimmerCurve],
        scaledBy: -1,
      });
      localChannels.push(undefined);
      entry.exact.set('Dimmer', vIndex);
    }

    local.forEach((slot, i) => {
      const slotIndex = base + i;
      entry.all.push(slotIndex);
      if (slot.intensity) entry.intensity.push(slotIndex);
      const name = slot.attribute.split('.')[0] as string;
      push(entry.byKey, slot.attribute, slotIndex);
      if (name !== slot.attribute) push(entry.byKey, name, slotIndex);
      index.keys.set(slot.key, slotIndex);
      index.channels.push(localChannels[i]);
      index.cells.push(localChannels[i]?.cell ?? -1);
      slots.push(slot);
    });
    index.fixtures.set(fixture.id, entry);
  }

  return { slots, index, diagnostics };
}

function toMap(profiles: readonly FixtureProfile[]): Map<string, FixtureProfile> {
  return new Map(profiles.map((p) => [p.id, p]));
}

function push(map: Map<string, number[]>, key: string, value: number): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Trade the physical DMX channel of Pan and Tilt for each cell that has both. Returns the slots
 * that were swapped.
 */
function swapPanTilt(local: ProgramSlot[]): Set<ProgramSlot> {
  const swapped = new Set<ProgramSlot>();
  const byCell = new Map<string, { pan?: ProgramSlot; tilt?: ProgramSlot }>();
  for (const slot of local) {
    const dot = slot.attribute.indexOf('.');
    const name = dot < 0 ? slot.attribute : slot.attribute.slice(0, dot);
    if (name !== 'Pan' && name !== 'Tilt') continue;
    const cell = dot < 0 ? '' : slot.attribute.slice(dot);
    const pair = byCell.get(cell) ?? {};
    if (name === 'Pan') pair.pan = slot;
    else pair.tilt = slot;
    byCell.set(cell, pair);
  }
  for (const { pan, tilt } of byCell.values()) {
    if (!pan || !tilt) continue;
    const phys = {
      universe: pan.universe,
      address: pan.address,
      resolution: pan.resolution,
      default: pan.default,
    };
    pan.universe = tilt.universe;
    pan.address = tilt.address;
    pan.resolution = tilt.resolution;
    pan.default = tilt.default;
    tilt.universe = phys.universe;
    tilt.address = phys.address;
    tilt.resolution = phys.resolution;
    tilt.default = phys.default;
    swapped.add(pan);
    swapped.add(tilt);
  }
  return swapped;
}

/** Set `slot.offset` of the fixture's Pan and Tilt slots (see the module notes). */
function applyPanTiltOffsets(
  fixture: Fixture,
  profile: FixtureProfile,
  local: ProgramSlot[],
  swapped: ReadonlySet<ProgramSlot>,
  diagnostics: Diagnostic[],
): void {
  const axes = [
    { name: 'Pan', degrees: fixture.panOffsetDeg, own: 'panRangeDeg', other: 'tiltRangeDeg' },
    { name: 'Tilt', degrees: fixture.tiltOffsetDeg, own: 'tiltRangeDeg', other: 'panRangeDeg' },
  ] as const;
  for (const axis of axes) {
    if (!axis.degrees) continue;
    const targets = local.filter((slot) => slot.attribute.split('.')[0] === axis.name);
    if (targets.length === 0) continue;
    const missing = new Set<string>();
    for (const slot of targets) {
      // A swapped attribute moves the other physical axis, so that axis' range is the scale.
      const rangeKey = swapped.has(slot) ? axis.other : axis.own;
      const range = profile.physical?.[rangeKey];
      if (range === undefined) {
        missing.add(rangeKey);
        continue;
      }
      slot.offset = Math.max(-1, Math.min(1, axis.degrees / range));
    }
    for (const rangeKey of missing) {
      diagnostics.push({
        level: 'warning',
        message: `Fixture "${fixture.name}": ${axis.name.toLowerCase()} offset of ${axis.degrees} deg ignored, profile ${profile.model} has no physical.${rangeKey}`,
        ref: { fixtureId: fixture.id },
      });
    }
  }
}
