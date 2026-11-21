import type { Capability, ChannelDef, Wheel } from '../schemas/index.js';

/**
 * Beam fields of a fixture's visual summary (SPEC §5.4, §10.2): zoom, strobe, shutter, gobo,
 * prism and iris, derived from the slot values and the capabilities of the profile channels.
 * `fixtureVisualState` (`visual.ts`) runs this for the live stream and for cue previews, so
 * Live and Preview agree. Everything that depends on the profile is precomputed once per
 * program version ({@link buildBeamLayout}); per frame it is a few array scans and no
 * allocation unless the fixture actually shows a gobo.
 *
 * - **zoom** (0..1, 0 = narrowest beam): where the Zoom value sits in the profile's beam angle
 *   range. With degree capabilities on the Zoom channel the angle is read from the capability
 *   (and normalized to `physical.beamAngleDeg`, else the extremes of the capabilities), so a
 *   channel that runs wide to narrow still maps correctly. Otherwise the raw channel value.
 *   Present for every fixture that has a Zoom channel.
 * - **shutter** (`Shutter*`, `Shutter*Strobe`, `Strobe*` channels, any of them): a `closed`
 *   capability closes the shutter (`shutterClosed`); a `strobe` capability gives `strobeHz`:
 *   its physical range when stated in Hz, else 1..20 Hz across the capability. A dedicated
 *   strobe channel (`Strobe*`, `Shutter*Strobe`) without capabilities strobes at 1 + 19 x
 *   value Hz above value 0; a plain `Shutter` channel without capabilities is treated as open.
 * - **gobo**: the first gobo wheel (`Gobo1`, `Gobo2`, ...) whose capability at the current
 *   value names a wheel slot that is not an open slot. `wheelId` / `slotIndex` identify the
 *   slot in the profile's `wheels` (so the web finds its `image` and name), `rotationDeg` /
 *   `spinHz` come from the matching `GoboNPos` channel (an angle in degrees, else a rotation
 *   rate; without capabilities the value maps to 0..360 degrees).
 * - **prism**: `true` when a `Prism*` capability that is not an open / off one is selected (a
 *   Prism channel without capabilities counts as on above 0).
 * - **iris** (0..1, the closed fraction): from `%` (open percent) capabilities; else linear
 *   away from an `open` capability at the start or end of the range. Not present when the
 *   channel gives no such hint.
 *
 * Defaults are omitted: no `strobeHz`/`shutterClosed`/`gobo`/`prism`/`iris` while steady,
 * open and plain.
 */

export interface BeamChannelInfo {
  channel: ChannelDef;
  wheels: readonly Wheel[];
  /** `physical.beamAngleDeg` of the profile. */
  beamAngleDeg?: readonly [number, number] | undefined;
}

/** The beam fields of a visual summary; see the module notes. */
export interface BeamVisual {
  zoom?: number;
  strobeHz?: number;
  shutterClosed?: boolean;
  gobo?: { wheelId: string; slotIndex: number; rotationDeg?: number; spinHz?: number };
  prism?: boolean;
  iris?: number;
}

interface Seg {
  from: number;
  to: number;
  a: number;
  b: number;
}

interface RangeChannel {
  slot: number;
  max: number;
  segs: Seg[];
}

interface ShutterModel extends RangeChannel {
  /** Per segment: `true` closed, `false` strobe (`a`..`b` Hz). */
  closed: boolean[];
  /** A dedicated strobe channel without capabilities. */
  plainStrobe: boolean;
}

interface PosModel extends RangeChannel {
  /** Per segment: an angle in degrees (else a rotation rate in Hz). */
  deg: boolean[];
  /** No usable capabilities: the value maps to 0..360 degrees. */
  plain: boolean;
}

interface GoboModel {
  n: number;
  slot: number;
  max: number;
  entries: { from: number; to: number; wheelId: string; slotIndex: number }[];
}

export interface BeamLayout {
  zoom: RangeChannel | null;
  shutters: ShutterModel[];
  gobos: GoboModel[];
  /** `GoboNPos` channels by wheel number N. */
  goboPos: Map<number, PosModel>;
  prisms: (RangeChannel & { plain: boolean; on: boolean[] })[];
  iris: RangeChannel | null;
}

const SHUTTER = /^(Shutter\d*|Shutter\d+Strobe\w*|Strobe\w*)$/;
const PLAIN_STROBE = /^(Shutter\d+Strobe\w*|Strobe\w*)$/;
/** Without a physical rate the top of a strobe range runs at this many Hz. */
const FALLBACK_MAX_HZ = 20;
const OPEN_NAME = /\b(open|off|none|no prism|no gobo)\b/i;

/** Attribute names whose channel the beam layout needs ({@link BeamChannelInfo}). */
export function isBeamAttribute(name: string): boolean {
  return (
    name === 'Zoom' ||
    name === 'Iris' ||
    /^(Gobo\d+|Gobo\d+Pos|Prism\d+)$/.test(name) ||
    SHUTTER.test(name)
  );
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

function maxOf(channel: ChannelDef): number {
  return 2 ** channel.resolution - 1;
}

function hasRange(
  cap: Capability,
): cap is Capability & { physicalFrom: number; physicalTo: number } {
  return (
    typeof cap.physicalFrom === 'number' &&
    typeof cap.physicalTo === 'number' &&
    Number.isFinite(cap.physicalFrom) &&
    Number.isFinite(cap.physicalTo)
  );
}

const unitOf = (cap: Capability): string => (cap.physicalUnit ?? '').trim().toLowerCase();
const isDeg = (unit: string): boolean => unit === 'deg' || unit === '°' || unit === 'degrees';

function segAt<T extends Seg>(segs: readonly T[], dmx: number): T | undefined {
  for (const seg of segs) if (dmx >= seg.from && dmx <= seg.to) return seg;
  return undefined;
}

function lerpSeg(seg: Seg, dmx: number): number {
  const span = seg.to - seg.from;
  return span > 0 ? seg.a + ((seg.b - seg.a) * (dmx - seg.from)) / span : seg.b;
}

/**
 * Add the beam model for one slot to a fixture's layout. `name` is the attribute name without
 * its cell suffix; slots of cells and attributes that are no beam attributes are ignored.
 */
export function buildBeamLayout(
  layout: BeamLayout | null,
  name: string,
  slot: number,
  info: BeamChannelInfo,
): BeamLayout {
  const out: BeamLayout = layout ?? {
    zoom: null,
    shutters: [],
    gobos: [],
    goboPos: new Map(),
    prisms: [],
    iris: null,
  };
  const { channel } = info;
  if (channel.cell !== undefined) return out;
  const caps = channel.capabilities ?? [];
  const max = maxOf(channel);
  if (name === 'Zoom') {
    if (!out.zoom) out.zoom = zoomModel(slot, max, caps, info.beamAngleDeg);
  } else if (name === 'Iris') {
    if (!out.iris) out.iris = irisModel(slot, max, caps);
  } else if (SHUTTER.test(name)) {
    out.shutters.push(shutterModel(slot, max, caps, PLAIN_STROBE.test(name)));
  } else if (/^Prism\d+$/.test(name)) {
    const on = caps.map((c) => c.kind !== 'open' && c.kind !== 'closed' && !OPEN_NAME.test(c.name));
    out.prisms.push({
      slot,
      max,
      segs: caps.map((c) => ({ from: c.dmxFrom, to: c.dmxTo, a: 0, b: 0 })),
      on,
      plain: caps.length === 0,
    });
  } else {
    const gobo = /^Gobo(\d+)$/.exec(name);
    const pos = /^Gobo(\d+)Pos$/.exec(name);
    if (gobo) {
      const entries: GoboModel['entries'] = [];
      for (const cap of caps) {
        if (cap.wheelId === undefined || cap.slotIndex === undefined || cap.kind === 'open')
          continue;
        if (cap.kind === 'closed') continue;
        const wheelSlot = info.wheels.find((w) => w.id === cap.wheelId)?.slots[cap.slotIndex];
        if (!wheelSlot) continue;
        if (!wheelSlot.image && OPEN_NAME.test(wheelSlot.name)) continue;
        entries.push({
          from: cap.dmxFrom,
          to: cap.dmxTo,
          wheelId: cap.wheelId,
          slotIndex: cap.slotIndex,
        });
      }
      out.gobos.push({ n: Number(gobo[1]), slot, max, entries });
    } else if (pos) {
      out.goboPos.set(Number(pos[1]), posModel(slot, max, caps));
    }
  }
  return out;
}

function zoomModel(
  slot: number,
  max: number,
  caps: readonly Capability[],
  beamAngle: readonly [number, number] | undefined,
): RangeChannel {
  const degCaps = caps.filter((c) => hasRange(c) && isDeg(unitOf(c)));
  const segs: Seg[] = [];
  if (degCaps.length > 0) {
    let lo = Infinity;
    let hi = -Infinity;
    if (beamAngle) {
      lo = Math.min(beamAngle[0], beamAngle[1]);
      hi = Math.max(beamAngle[0], beamAngle[1]);
    } else {
      for (const c of degCaps) {
        lo = Math.min(lo, c.physicalFrom as number, c.physicalTo as number);
        hi = Math.max(hi, c.physicalFrom as number, c.physicalTo as number);
      }
    }
    if (hi > lo) {
      for (const c of degCaps) {
        segs.push({
          from: c.dmxFrom,
          to: c.dmxTo,
          a: clamp01(((c.physicalFrom as number) - lo) / (hi - lo)),
          b: clamp01(((c.physicalTo as number) - lo) / (hi - lo)),
        });
      }
    }
  }
  return { slot, max, segs };
}

function shutterModel(
  slot: number,
  max: number,
  caps: readonly Capability[],
  dedicated: boolean,
): ShutterModel {
  const segs: Seg[] = [];
  const closed: boolean[] = [];
  for (const cap of caps) {
    if (cap.kind === 'closed') {
      segs.push({ from: cap.dmxFrom, to: cap.dmxTo, a: 0, b: 0 });
      closed.push(true);
    } else if (cap.kind === 'strobe') {
      const hz = hasRange(cap) && unitOf(cap) === 'hz';
      segs.push({
        from: cap.dmxFrom,
        to: cap.dmxTo,
        a: hz ? cap.physicalFrom : 1,
        b: hz ? cap.physicalTo : FALLBACK_MAX_HZ,
      });
      closed.push(false);
    }
  }
  return { slot, max, segs, closed, plainStrobe: dedicated && caps.length === 0 };
}

function posModel(slot: number, max: number, caps: readonly Capability[]): PosModel {
  const segs: Seg[] = [];
  const deg: boolean[] = [];
  for (const cap of caps) {
    if (!hasRange(cap)) continue;
    const unit = unitOf(cap);
    let scale = 1;
    if (unit === 'rpm') scale = 1 / 60;
    else if (!isDeg(unit) && unit !== 'hz') continue;
    segs.push({
      from: cap.dmxFrom,
      to: cap.dmxTo,
      a: cap.physicalFrom * scale,
      b: cap.physicalTo * scale,
    });
    deg.push(isDeg(unit));
  }
  return { slot, max, segs, deg, plain: caps.length === 0 };
}

function irisModel(slot: number, max: number, caps: readonly Capability[]): RangeChannel | null {
  const segs: Seg[] = [];
  const sorted = [...caps].sort((x, y) => x.dmxFrom - y.dmxFrom);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const leadingOpen = first?.kind === 'open';
  const trailingOpen = !leadingOpen && last?.kind === 'open' && sorted.length > 1;
  for (const cap of sorted) {
    if (cap.kind === 'open') {
      segs.push({ from: cap.dmxFrom, to: cap.dmxTo, a: 0, b: 0 });
    } else if (hasRange(cap) && unitOf(cap) === '%') {
      segs.push({
        from: cap.dmxFrom,
        to: cap.dmxTo,
        a: clamp01(1 - cap.physicalFrom / 100),
        b: clamp01(1 - cap.physicalTo / 100),
      });
    } else if (cap.kind !== 'effect' && (leadingOpen || trailingOpen)) {
      if (leadingOpen && first) {
        const start = first.dmxTo;
        const span = Math.max(1, max - start);
        segs.push({
          from: cap.dmxFrom,
          to: cap.dmxTo,
          a: clamp01((cap.dmxFrom - start) / span),
          b: clamp01((cap.dmxTo - start) / span),
        });
      } else if (last) {
        const end = last.dmxFrom;
        const span = Math.max(1, end);
        segs.push({
          from: cap.dmxFrom,
          to: cap.dmxTo,
          a: clamp01((end - cap.dmxFrom) / span),
          b: clamp01((end - cap.dmxTo) / span),
        });
      }
    }
  }
  return segs.length > 0 ? { slot, max, segs } : null;
}

const dmxOf = (value: number, max: number): number => Math.round(clamp01(value) * max);

function round(value: number, step: number): number {
  return Math.round(value / step) * step;
}

/** Write the beam fields of a fixture into `out` (only the non-default ones). */
export function applyBeam(values: ArrayLike<number>, beam: BeamLayout, out: BeamVisual): void {
  const { zoom } = beam;
  if (zoom) {
    const v = clamp01(values[zoom.slot] ?? 0);
    const seg = zoom.segs.length > 0 ? segAt(zoom.segs, dmxOf(v, zoom.max)) : undefined;
    out.zoom = seg ? lerpSeg(seg, dmxOf(v, zoom.max)) : v;
  }

  let hz = 0;
  let closed = false;
  for (const shutter of beam.shutters) {
    const v = clamp01(values[shutter.slot] ?? 0);
    if (shutter.plainStrobe) {
      if (v > 0.02) hz = Math.max(hz, 1 + 19 * v);
      continue;
    }
    const dmx = dmxOf(v, shutter.max);
    for (let i = 0; i < shutter.segs.length; i++) {
      const seg = shutter.segs[i] as Seg;
      if (dmx < seg.from || dmx > seg.to) continue;
      if (shutter.closed[i]) closed = true;
      else hz = Math.max(hz, Math.max(0, lerpSeg(seg, dmx)));
      break;
    }
  }
  if (closed) out.shutterClosed = true;
  else if (hz > 0) out.strobeHz = round(hz, 0.1);

  for (const gobo of beam.gobos) {
    const dmx = dmxOf(values[gobo.slot] ?? 0, gobo.max);
    let found: GoboModel['entries'][number] | undefined;
    for (const e of gobo.entries) {
      if (dmx >= e.from && dmx <= e.to) {
        found = e;
        break;
      }
    }
    if (!found) continue;
    const g: NonNullable<BeamVisual['gobo']> = {
      wheelId: found.wheelId,
      slotIndex: found.slotIndex,
    };
    const pos = beam.goboPos.get(gobo.n);
    if (pos) {
      const v = clamp01(values[pos.slot] ?? 0);
      const pd = dmxOf(v, pos.max);
      const seg = segAt(pos.segs, pd);
      if (seg) {
        const idx = pos.segs.indexOf(seg);
        const amount = lerpSeg(seg, pd);
        if (pos.deg[idx]) {
          if (amount !== 0) g.rotationDeg = round(amount, 0.5);
        } else if (amount !== 0) g.spinHz = round(amount, 0.01);
      } else if (pos.plain && v > 0) g.rotationDeg = round(v * 360, 0.5);
    }
    out.gobo = g;
    break;
  }

  for (const prism of beam.prisms) {
    const v = clamp01(values[prism.slot] ?? 0);
    if (prism.plain) {
      if (v > 0) out.prism = true;
      continue;
    }
    const dmx = dmxOf(v, prism.max);
    const seg = segAt(prism.segs, dmx);
    if (seg && prism.on[prism.segs.indexOf(seg)]) out.prism = true;
  }

  const { iris } = beam;
  if (iris) {
    const dmx = dmxOf(values[iris.slot] ?? 0, iris.max);
    const seg = segAt(iris.segs, dmx);
    if (seg) {
      const closedFraction = lerpSeg(seg, dmx);
      if (closedFraction > 0.005) out.iris = round(closedFraction, 0.01);
    }
  }
}
