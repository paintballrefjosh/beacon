import type { Capability, Fixture, FixtureProfile } from '@beacon/core';
import type { VisualExtras, VisualInput } from '../plan/visual.js';

/**
 * Zoom and shutter for a Preview. The per-fixture summary (`state:fixtures`, cue state) has
 * only intensity, colour, pan and tilt, but a cue preview also returns the resolved slot values
 * (`${fixtureId}/${attribute}`, normalized), so the 3D view reads Zoom and the shutter from
 * those. When the summary itself starts to carry `zoom` / `strobeHz` / `shutterClosed` they
 * win (see `VisualExtras`).
 *
 * Shutter: the Shutter / Strobe channel's capability at the slot's DMX value decides:
 * `closed` shuts the fixture, `strobe` strobes it (Hz from the capability's physical range
 * when it states Hz, else 1..20 Hz across the range), anything else is open. A fixture
 * without capabilities on that channel is treated as open.
 */

const SHUTTER_ATTRIBUTE = /^(Shutter\d*|Shutter\d+Strobe\w*|Strobe\w*)$/;
/** Without a physical rate the top of a strobe range runs at this many Hz. */
const FALLBACK_MAX_HZ = 20;

interface ShutterChannel {
  attribute: string;
  resolution: number;
  capabilities: readonly Capability[];
}

function channelsOf(fixture: Fixture, profile: FixtureProfile | undefined): ShutterChannel[] {
  const mode = profile?.modes.find((m) => m.id === fixture.modeId) ?? profile?.modes[0];
  if (!mode) return [];
  const out: ShutterChannel[] = [];
  for (const channel of mode.channels) {
    if (!SHUTTER_ATTRIBUTE.test(channel.attribute) || channel.cell !== undefined) continue;
    if (!channel.capabilities || channel.capabilities.length === 0) continue;
    out.push({
      attribute: channel.attribute,
      resolution: channel.resolution,
      capabilities: channel.capabilities,
    });
  }
  return out;
}

/** What a normalized shutter value means: closed, strobing at `hz`, or plain open (`null`). */
export function shutterState(
  channel: Pick<ShutterChannel, 'resolution' | 'capabilities'>,
  value: number,
): { closed: boolean; strobeHz: number } | null {
  const max = 2 ** channel.resolution - 1;
  const dmx = Math.round(Math.min(1, Math.max(0, value)) * max);
  const capability = channel.capabilities.find((c) => dmx >= c.dmxFrom && dmx <= c.dmxTo);
  if (!capability) return null;
  if (capability.kind === 'closed') return { closed: true, strobeHz: 0 };
  if (capability.kind !== 'strobe') return null;
  const span = capability.dmxTo - capability.dmxFrom;
  const fraction = span > 0 ? (dmx - capability.dmxFrom) / span : 1;
  const from = capability.physicalFrom;
  const to = capability.physicalTo;
  const hz =
    capability.physicalUnit?.toLowerCase() === 'hz' && from !== undefined && to !== undefined
      ? from + (to - from) * fraction
      : 1 + (FALLBACK_MAX_HZ - 1) * fraction;
  return { closed: false, strobeHz: Math.max(0, hz) };
}

export type VisualEnricher = (
  visuals: readonly VisualInput[],
  slotValues: Readonly<Record<string, number>>,
) => readonly VisualInput[];

/**
 * Builds the enricher for a rig: it adds `zoom` (the Zoom slot value) and the shutter state
 * to the visuals of a preview. Visuals that gain nothing are returned as they are.
 */
export function makeVisualEnricher(
  fixtures: readonly Fixture[],
  profiles: ReadonlyMap<string, FixtureProfile>,
): VisualEnricher {
  const shutters = new Map<string, ShutterChannel[]>();
  for (const fixture of fixtures) {
    const channels = channelsOf(fixture, profiles.get(fixture.profileId));
    if (channels.length > 0) shutters.set(fixture.id, channels);
  }
  return (visuals, slotValues) =>
    visuals.map((visual) => {
      const extras: VisualExtras = {};
      const zoom = slotValues[`${visual.fixtureId}/Zoom`];
      if (zoom !== undefined && visual.zoom === undefined) extras.zoom = zoom;
      for (const channel of shutters.get(visual.fixtureId) ?? []) {
        const value = slotValues[`${visual.fixtureId}/${channel.attribute}`];
        if (value === undefined) continue;
        const state = shutterState(channel, value);
        if (!state) continue;
        if (state.closed) extras.shutterClosed = true;
        else if (state.strobeHz > 0)
          extras.strobeHz = Math.max(extras.strobeHz ?? 0, state.strobeHz);
      }
      return Object.keys(extras).length === 0 ? visual : { ...visual, ...extras };
    });
}
