import { channelByteWidth, fixtureProfileSchema, newId } from '@beacon/core';
import type {
  Capability,
  ChannelDef,
  FixtureMode,
  FixtureModeId,
  FixtureProfile,
  FixtureProfileId,
} from '@beacon/core';
import { formatPercent } from '../i18n/format.js';

/** `0.5` -> `50%`; whole percent, or one decimal when that matters (`0.004` -> `0.4%`). */
export function percent(normalized: number): string {
  const value = normalized * 100;
  const rounded = Math.round(value);
  return Math.abs(value - rounded) < 0.05
    ? formatPercent(rounded / 100)
    : formatPercent(value / 100, 1);
}

/** Native DMX value (0..2^bits-1) of a normalized 0..1 level. */
export function toNative(normalized: number, resolution: 8 | 16 | 24): number {
  const max = 2 ** resolution - 1;
  return Math.min(max, Math.max(0, Math.round(normalized * max)));
}

export function toNormalized(native: number, resolution: 8 | 16 | 24): number {
  return Math.min(1, Math.max(0, native / (2 ** resolution - 1)));
}

/** The bytes (coarse first) a normalized value is sent as on a channel of that resolution. */
export function channelBytes(normalized: number, resolution: 8 | 16 | 24): number[] {
  const native = toNative(normalized, resolution);
  const width = resolution / 8;
  const bytes: number[] = [];
  for (let i = 0; i < width; i++) {
    bytes.push(Math.floor(native / 256 ** (width - 1 - i)) % 256);
  }
  return bytes;
}

/** A new, valid profile with one mode and a single Dimmer channel: the start of "New profile". */
export function blankProfile(defaults: { mode: string; channelName: string }): FixtureProfile {
  const modeId = newId<FixtureModeId>();
  return {
    id: newId<FixtureProfileId>(),
    manufacturer: 'Generic',
    model: 'New fixture',
    shortName: 'New',
    revision: '1',
    source: 'user',
    modes: [
      {
        id: modeId,
        name: defaults.mode,
        footprint: 1,
        channels: [
          {
            offset: 0,
            attribute: 'Dimmer',
            name: defaults.channelName,
            resolution: 8,
            default: 0,
          },
        ],
      },
    ],
  };
}

/** An editable copy of a library profile: new id and mode ids, owned by the user. */
export function copyForEditing(profile: FixtureProfile): FixtureProfile {
  return {
    ...structuredClone(profile),
    id: newId<FixtureProfileId>(),
    source: 'user',
    revision: '1',
    modes: structuredClone(profile.modes).map((mode) => ({ ...mode, id: newId<FixtureModeId>() })),
  };
}

export function emptyMode(name: string): FixtureMode {
  return { id: newId<FixtureModeId>(), name, footprint: 1, channels: [] };
}

/** Duplicate a mode under a new id and name (a quick way to make "Basic" from "Extended"). */
export function duplicateMode(mode: FixtureMode, name: string): FixtureMode {
  return { ...structuredClone(mode), id: newId<FixtureModeId>(), name };
}

/** The first offset where a channel of `width` addresses fits after the existing channels. */
export function nextChannelOffset(mode: FixtureMode, width = 1): number {
  const used = new Set<number>();
  for (const channel of mode.channels) {
    for (let b = 0; b < channelByteWidth(channel); b++) used.add(channel.offset + b);
  }
  let offset = 0;
  for (;;) {
    let fits = true;
    for (let b = 0; b < width; b++) {
      if (used.has(offset + b)) {
        fits = false;
        offset += b + 1;
        break;
      }
    }
    if (fits) return offset;
  }
}

/** A mode with a channel added at the first free offset; the footprint grows to fit. */
export function withNewChannel(mode: FixtureMode, attribute = 'Dimmer'): FixtureMode {
  const offset = nextChannelOffset(mode);
  const channel: ChannelDef = { offset, attribute, resolution: 8, default: 0 };
  return {
    ...mode,
    footprint: Math.min(512, Math.max(mode.footprint, offset + 1)),
    channels: [...mode.channels, channel],
  };
}

/** Footprint needed by the channels (at least 1). */
export function neededFootprint(mode: Pick<FixtureMode, 'channels'>): number {
  return Math.max(1, ...mode.channels.map((channel) => channel.offset + channelByteWidth(channel)));
}

/** Replace one channel; a wider resolution grows the footprint when it no longer fits. */
export function withChannel(mode: FixtureMode, index: number, next: ChannelDef): FixtureMode {
  const channels = mode.channels.map((channel, i) => (i === index ? next : channel));
  const needed = neededFootprint({ channels });
  return { ...mode, channels, footprint: Math.max(mode.footprint, Math.min(512, needed)) };
}

export function withoutChannel(mode: FixtureMode, index: number): FixtureMode {
  return { ...mode, channels: mode.channels.filter((_, i) => i !== index) };
}

/** Make the footprint exactly what the channels need. */
export function fitFootprint(mode: FixtureMode): FixtureMode {
  return { ...mode, footprint: Math.min(512, neededFootprint(mode)) };
}

export interface ValidationIssue {
  /** Dotted path into the profile, e.g. `modes.0.channels.2.offset`. */
  path: (string | number)[];
  message: string;
}

export type Validation =
  { ok: true; profile: FixtureProfile; issues: [] } | { ok: false; issues: ValidationIssue[] };

export function validateProfile(draft: unknown): Validation {
  const parsed = fixtureProfileSchema.safeParse(draft);
  if (parsed.success) return { ok: true, profile: parsed.data, issues: [] };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.filter((p): p is string | number => typeof p !== 'symbol'),
      message: issue.message,
    })),
  };
}

/** Human location of an issue: `Mode "Basic" › channel 3 › offset`. */
export function describeIssuePath(
  profile: Pick<FixtureProfile, 'modes'>,
  path: readonly (string | number)[],
  labels: { mode(name: string): string; channel(n: number): string; capability(n: number): string },
): string {
  const parts: string[] = [];
  let cursor = 0;
  if (path[cursor] === 'modes' && typeof path[cursor + 1] === 'number') {
    const mode = profile.modes[path[cursor + 1] as number];
    parts.push(labels.mode(mode?.name ?? String((path[cursor + 1] as number) + 1)));
    cursor += 2;
    if (path[cursor] === 'channels' && typeof path[cursor + 1] === 'number') {
      const channelIndex = path[cursor + 1] as number;
      const channel = mode?.channels[channelIndex];
      parts.push(labels.channel(channel ? channel.offset + 1 : channelIndex + 1));
      cursor += 2;
      if (path[cursor] === 'capabilities' && typeof path[cursor + 1] === 'number') {
        parts.push(labels.capability((path[cursor + 1] as number) + 1));
        cursor += 2;
      }
    }
  }
  for (; cursor < path.length; cursor++) parts.push(String(path[cursor]));
  return parts.join(' › ');
}

export interface CapabilityProblem {
  kind: 'gap' | 'overlap' | 'beyond';
  from: number;
  to: number;
}

/**
 * Non-blocking observations about a channel's ranges: unnamed gaps, overlaps and ranges past the
 * channel's resolution. Gaps are normal (DMX values with no special function) but worth a glance.
 */
export function capabilityProblems(channel: ChannelDef): CapabilityProblem[] {
  const caps = [...(channel.capabilities ?? [])].sort((a, b) => a.dmxFrom - b.dmxFrom);
  if (caps.length === 0) return [];
  const max = 2 ** channel.resolution - 1;
  const problems: CapabilityProblem[] = [];
  let expected = 0;
  for (const cap of caps) {
    if (cap.dmxTo > max)
      problems.push({ kind: 'beyond', from: Math.max(cap.dmxFrom, max + 1), to: cap.dmxTo });
    if (cap.dmxFrom > expected) problems.push({ kind: 'gap', from: expected, to: cap.dmxFrom - 1 });
    else if (cap.dmxFrom < expected) {
      problems.push({ kind: 'overlap', from: cap.dmxFrom, to: Math.min(expected - 1, cap.dmxTo) });
    }
    expected = Math.max(expected, cap.dmxTo + 1);
  }
  if (expected <= max) problems.push({ kind: 'gap', from: expected, to: max });
  return problems;
}

/** A capability that continues where the channel's last range ends (or covers it all if none). */
export function nextCapability(channel: ChannelDef, name: string): Capability {
  const max = 2 ** channel.resolution - 1;
  const caps = channel.capabilities ?? [];
  const last = caps.reduce((m, c) => Math.max(m, c.dmxTo), -1);
  const from = Math.min(max, last + 1);
  let id = `range-${caps.length + 1}`;
  const taken = new Set(caps.map((c) => c.id));
  for (let n = caps.length + 1; taken.has(id); n++) id = `range-${n + 1}`;
  return { id, name, kind: 'generic', dmxFrom: from, dmxTo: max };
}

/** The capability active at a native DMX value, if any. */
export function capabilityAt(channel: ChannelDef, native: number): Capability | undefined {
  return channel.capabilities?.find((c) => native >= c.dmxFrom && native <= c.dmxTo);
}

/** Whether two profiles differ (by value); used for the "unsaved changes" state. */
export function sameProfile(a: FixtureProfile, b: FixtureProfile): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Absolute DMX slot (1-based) of a channel for a fixture patched at `address`. */
export function slotOf(address: number, channel: Pick<ChannelDef, 'offset'>): number {
  return address + channel.offset;
}
