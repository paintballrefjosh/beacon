import type { Fixture, FixtureProfile } from '@beacon/core';
import type { T } from '../i18n/index.js';
import type { RdmDevice, RdmPatchMode } from '../api/rdm-contract.js';

/** Last DMX address a device uses (start + footprint - 1). */
export function deviceEnd(device: Pick<RdmDevice, 'startAddress' | 'footprint'>): number {
  return device.startAddress + Math.max(device.footprint, 1) - 1;
}

/** "Chauvet DJ Intimidator", or the manufacturer and model ids when the device did not say. */
export function deviceName(device: RdmDevice): string {
  const maker = device.manufacturer ?? `0x${device.manufacturerId.toString(16).toUpperCase()}`;
  const model = device.model ?? `0x${device.modelId.toString(16).toUpperCase()}`;
  return `${maker} ${model}`;
}

/** A range of DMX addresses somebody else uses. */
export interface AddressSpan {
  name: string;
  start: number;
  end: number;
}

export type AddressProblem = 'integer' | 'range' | null;

export interface AddressCheck {
  problem: AddressProblem;
  /** Highest start address that still fits the footprint. */
  max: number;
  /** Names of the spans the new range would cover (a warning, not an error). */
  overlaps: string[];
}

/** Check a start address: a whole number in 1..(512 - footprint + 1); list overlaps. */
export function checkAddress(
  address: number,
  footprint: number,
  others: readonly AddressSpan[],
): AddressCheck {
  const size = Math.max(footprint, 1);
  const max = 512 - size + 1;
  if (!Number.isInteger(address)) return { problem: 'integer', max, overlaps: [] };
  if (address < 1 || address > max) return { problem: 'range', max, overlaps: [] };
  const end = address + size - 1;
  const overlaps = others.filter((span) => span.start <= end && address <= span.end);
  return { problem: null, max, overlaps: overlaps.map((span) => span.name) };
}

/** Devices whose address ranges intersect another device's on the same line. */
export function overlappingUids(devices: readonly RdmDevice[]): Set<string> {
  const found = new Set<string>();
  for (const [i, a] of devices.entries()) {
    for (const b of devices.slice(i + 1)) {
      if (a.startAddress <= deviceEnd(b) && b.startAddress <= deviceEnd(a)) {
        found.add(a.uid);
        found.add(b.uid);
      }
    }
  }
  return found;
}

/** The address spans the show's patch uses on one universe, optionally without one fixture. */
export function patchedSpans(
  fixtures: readonly Fixture[],
  profiles: readonly FixtureProfile[],
  universe: number,
  exceptFixtureId?: string,
): AddressSpan[] {
  const spans: AddressSpan[] = [];
  for (const fixture of fixtures) {
    if (!fixture.patch || fixture.patch.universe !== universe || fixture.id === exceptFixtureId) {
      continue;
    }
    const mode = profiles
      .find((profile) => profile.id === fixture.profileId)
      ?.modes.find((candidate) => candidate.id === fixture.modeId);
    const footprint = Math.max(mode?.footprint ?? 1, 1);
    spans.push({
      name: fixture.name,
      start: fixture.patch.address,
      end: fixture.patch.address + footprint - 1,
    });
  }
  return spans;
}

export type SkipReason =
  'alreadyPatched' | 'noMatch' | 'notPatched' | 'otherUniverse' | 'sameAddress' | 'overflow';

export interface PatchChange {
  device: RdmDevice;
  /** `create`: the address the fixture is created at; `readdress`: the new address. */
  address: number;
  /** `readdress`: the address the device has now. */
  from?: number;
  fixtureName?: string;
}

export interface PatchPlan {
  mode: RdmPatchMode;
  changes: PatchChange[];
  skipped: { device: RdmDevice; reason: SkipReason }[];
}

/**
 * What a bulk patch action would do for the selected devices. Only devices the action applies
 * to are sent to the server; the others are listed with the reason they are left alone.
 */
export function planPatch(
  mode: RdmPatchMode,
  devices: readonly RdmDevice[],
  fixtures: readonly Fixture[],
  universe: number,
): PatchPlan {
  const plan: PatchPlan = { mode, changes: [], skipped: [] };
  for (const device of devices) {
    if (mode === 'create') {
      if (device.fixtureId) plan.skipped.push({ device, reason: 'alreadyPatched' });
      else if (!device.match) plan.skipped.push({ device, reason: 'noMatch' });
      else plan.changes.push({ device, address: device.startAddress });
      continue;
    }
    const fixture = fixtures.find((candidate) => candidate.id === device.fixtureId);
    if (!fixture?.patch) {
      plan.skipped.push({ device, reason: 'notPatched' });
    } else if (fixture.patch.universe !== universe) {
      plan.skipped.push({ device, reason: 'otherUniverse' });
    } else if (fixture.patch.address === device.startAddress) {
      plan.skipped.push({ device, reason: 'sameAddress' });
    } else if (fixture.patch.address + Math.max(device.footprint, 1) - 1 > 512) {
      plan.skipped.push({ device, reason: 'overflow' });
    } else {
      plan.changes.push({
        device,
        address: fixture.patch.address,
        from: device.startAddress,
        fixtureName: fixture.name,
      });
    }
  }
  return plan;
}

const KNOWN_CONFIDENCE = ['exact', 'high', 'medium', 'low', 'manufacturer', 'model'] as const;
type KnownConfidence = (typeof KNOWN_CONFIDENCE)[number];

/** A confidence level in words (unknown values are shown as the server sent them). */
export function confidenceLabel(t: T, confidence: string): string {
  return (KNOWN_CONFIDENCE as readonly string[]).includes(confidence)
    ? t(`rdm.confidence.${confidence as KnownConfidence}`)
    : confidence;
}

/** The label of personality `n` ("2: 16-channel"), from the descriptions when the device has them. */
export function personalityLabel(device: RdmDevice, n: number): string {
  const description = device.personality.descriptions?.[n - 1];
  return description ? `${n}: ${description}` : String(n);
}
