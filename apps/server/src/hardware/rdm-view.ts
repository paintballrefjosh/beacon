import { sensorUnitSymbol } from '@beacon/protocols';
import type { RdmDevice, RdmSensor } from '@beacon/protocols';
import type { RdmProfileMatch, RdmDeviceDescriptor } from '@beacon/fixtures';
import type { Fixture, FixtureProfile, RdmDeviceView, RdmMatch } from '@beacon/core';
import type { RdmStatusMessage } from '@beacon/protocols';

/** What a refresh read beyond the discovery summary (kept per device until the next refresh). */
export interface DeviceExtras {
  lampHours?: number;
  sensors?: { name: string; value: number; unit?: string }[];
  status?: { type: string; text: string }[];
}

export function sensorViews(sensors: readonly RdmSensor[]): NonNullable<DeviceExtras['sensors']> {
  const out: NonNullable<DeviceExtras['sensors']> = [];
  for (const sensor of sensors) {
    const value = sensor.scaledValue ?? sensor.value?.present;
    if (value === undefined) continue;
    const unit = sensorUnitSymbol(sensor.definition.unit);
    out.push({
      name: sensor.definition.description,
      value,
      ...(unit !== '' ? { unit } : {}),
    });
  }
  return out;
}

export function statusViews(
  messages: readonly RdmStatusMessage[],
): NonNullable<DeviceExtras['status']> {
  return messages.map((m) => ({
    type: m.statusTypeName,
    text:
      m.description ??
      `Message 0x${m.messageId.toString(16).padStart(4, '0')} (${m.value1}, ${m.value2})`,
  }));
}

/** What `matchRdm` needs to know about a discovered device. */
export function descriptorOf(device: RdmDevice): RdmDeviceDescriptor {
  const descriptions = device.personality.descriptions;
  return {
    manufacturerId: device.manufacturerId,
    modelId: device.modelId,
    manufacturer: device.manufacturer,
    model: device.model,
    footprint: device.footprint,
    personality: {
      current: device.personality.current,
      count: device.personality.count,
      description: descriptions?.find((d) => d.index === device.personality.current)?.description,
      descriptions: descriptions?.map((d) => ({
        index: d.index,
        footprint: d.footprint,
        description: d.description,
      })),
    },
  };
}

/** The venue profile that corresponds to a match, when the profile is already in the venue. */
export function venueProfileFor(
  match: RdmProfileMatch,
  venueProfiles: readonly FixtureProfile[],
): FixtureProfile | undefined {
  if (match.entry.key.startsWith('venue/')) {
    const id = match.entry.key.slice('venue/'.length);
    return venueProfiles.find((p) => p.id === id);
  }
  return venueProfiles.find(
    (p) =>
      p.manufacturer === match.entry.manufacturer &&
      p.model === match.entry.model &&
      p.source === match.entry.source,
  );
}

/** The mode of `profile` that the match picked (by index into the entry's modes, else by name). */
export function modeFor(
  match: RdmProfileMatch,
  profile: FixtureProfile | undefined,
): FixtureProfile['modes'][number] | undefined {
  if (!profile || !match.mode) return undefined;
  const byName = profile.modes.find(
    (m) => m.name === match.mode?.name && m.footprint === match.mode.footprint,
  );
  return byName ?? profile.modes[match.mode.index];
}

export function matchView(
  match: RdmProfileMatch,
  venueProfiles: readonly FixtureProfile[],
): RdmMatch {
  const venue = venueProfileFor(match, venueProfiles);
  const isVenueKey = match.entry.key.startsWith('venue/');
  const mode = modeFor(match, venue);
  return {
    profileId: venue?.id ?? match.entry.key,
    inVenue: venue !== undefined,
    ...(isVenueKey ? {} : { libraryKey: match.entry.key }),
    ...(mode ? { modeId: mode.id, modeName: mode.name } : {}),
    ...(!mode && match.mode ? { modeName: match.mode.name } : {}),
    confidence: match.mode?.confidence ?? 'unknown-mode',
    matchedBy: match.matchedBy,
    name: `${match.entry.manufacturer} ${match.entry.model}`,
  };
}

interface Span {
  from: number;
  to: number;
}

const overlaps = (a: Span, b: Span): boolean => a.from <= b.to && b.from <= a.to;

export interface ViewContext {
  /** The Beacon universe of the line. */
  universe: number;
  fixtures: readonly Fixture[];
  /** Footprint of a fixture (undefined when its profile or mode is unknown). */
  footprintOf(fixture: Fixture): number | undefined;
  venueProfiles: readonly FixtureProfile[];
}

/** Build the API view of every device on a line (patch cross-reference, conflicts, matches). */
export function buildViews(
  devices: readonly RdmDevice[],
  matches: readonly (RdmProfileMatch | null)[],
  extras: ReadonlyMap<string, DeviceExtras>,
  ctx: ViewContext,
): RdmDeviceView[] {
  const onUniverse = ctx.fixtures.filter((f) => f.patch?.universe === ctx.universe);
  return devices.map((device, i) => {
    const match = matches[i];
    const extra = extras.get(device.uid);
    const addressed = device.startAddress >= 1 && device.footprint >= 1;
    const span: Span = {
      from: device.startAddress,
      to: device.startAddress + Math.max(1, device.footprint) - 1,
    };
    let fixtureId: string | undefined;
    let conflict = false;
    if (addressed) {
      for (const fixture of onUniverse) {
        const address = fixture.patch?.address ?? 0;
        if (address === device.startAddress) {
          fixtureId ??= fixture.id;
          continue;
        }
        const footprint = ctx.footprintOf(fixture);
        if (
          footprint !== undefined &&
          overlaps(span, { from: address, to: address + footprint - 1 })
        ) {
          conflict = true;
        }
      }
      for (const other of devices) {
        if (other === device || other.startAddress === device.startAddress) continue;
        if (other.startAddress < 1 || other.footprint < 1) continue;
        if (
          overlaps(span, { from: other.startAddress, to: other.startAddress + other.footprint - 1 })
        ) {
          conflict = true;
        }
      }
    }
    const descriptions = device.personality.descriptions;
    const view: RdmDeviceView = {
      uid: device.uid,
      manufacturerId: device.manufacturerId,
      modelId: device.modelId,
      startAddress: device.startAddress,
      footprint: device.footprint,
      personality: {
        current: device.personality.current,
        count: device.personality.count,
        ...(descriptions ? { descriptions: descriptions.map((d) => d.description) } : {}),
      },
    };
    if (device.manufacturer !== undefined) view.manufacturer = device.manufacturer;
    if (device.model !== undefined) view.model = device.model;
    if (device.label !== undefined) view.label = device.label;
    if (device.softwareVersion !== undefined) view.softwareVersion = device.softwareVersion;
    if (extra?.lampHours !== undefined) view.lampHours = extra.lampHours;
    if (extra?.sensors) view.sensors = extra.sensors;
    if (extra?.status) view.status = extra.status;
    if (match) view.match = matchView(match, ctx.venueProfiles);
    if (fixtureId !== undefined) view.fixtureId = fixtureId;
    if (conflict) view.conflict = true;
    return view;
  });
}
