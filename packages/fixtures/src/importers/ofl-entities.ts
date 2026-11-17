import { round, toNumber } from '../util.js';
import type { UnknownRecord } from '../util.js';

/** A parsed OFL entity such as `"10.5Hz"` or `"slow"`. `unit` is '' for unit-less numbers. */
export interface Entity {
  value: number;
  unit: string;
}

/** OFL keyword values, all expressed as percentages (see OFL docs/capability-types.md). */
const KEYWORD_PERCENT: Readonly<Record<string, number>> = {
  'fast reverse': -100,
  'slow reverse': -1,
  stop: 0,
  slow: 1,
  fast: 100,
  'fast ccw': -100,
  'slow ccw': -1,
  'slow cw': 1,
  'fast cw': 100,
  instant: 0,
  short: 1,
  long: 100,
  near: 1,
  far: 100,
  off: 0,
  dark: 1,
  bright: 100,
  warm: -100,
  cto: -100,
  'warm / cto': -100,
  default: 0,
  cold: 100,
  ctb: 100,
  'cold / ctb': 100,
  weak: 1,
  strong: 100,
  closed: 0,
  narrow: 1,
  wide: 100,
  left: -100,
  center: 0,
  right: 100,
  top: -100,
  bottom: 100,
  low: 1,
  high: 100,
  small: 1,
  big: 100,
  out: 0,
  in: 100,
  open: 100,
};

const UNIT_NORMAL: Readonly<Record<string, string>> = {
  deg: 'deg',
  hz: 'Hz',
  bpm: 'bpm',
  rpm: 'rpm',
  s: 's',
  ms: 'ms',
  k: 'K',
  lm: 'lm',
  m: 'm',
  'm^3/min': 'm^3/min',
  '%': '%',
};

export function parseEntity(raw: unknown): Entity | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw, unit: '' } : undefined;
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  const m = /^(-?\d+(?:\.\d+)?)\s*(.*)$/.exec(text);
  if (m?.[1] !== undefined) {
    const value = Number(m[1]);
    const unit = (m[2] ?? '').trim();
    if (unit === '') return { value, unit: '' };
    const normal = UNIT_NORMAL[unit.toLowerCase()];
    return normal ? { value, unit: normal } : undefined;
  }
  const kw = KEYWORD_PERCENT[text.toLowerCase()];
  return kw === undefined ? undefined : { value: kw, unit: '%' };
}

/** Read `prop`, or `propStart`/`propEnd`, from a capability object. */
export function readRange(
  cap: UnknownRecord,
  prop: string,
): { from: Entity; to: Entity } | undefined {
  const single = parseEntity(cap[prop]);
  if (single) return { from: single, to: single };
  const from = parseEntity(cap[`${prop}Start`]);
  const to = parseEntity(cap[`${prop}End`]);
  return from && to ? { from, to } : undefined;
}

/** Properties that carry a capability's physical meaning, per capability type (first found wins). */
const PHYSICAL_PROPS: Readonly<Record<string, readonly string[]>> = {
  Pan: ['angle'],
  Tilt: ['angle'],
  PanContinuous: ['speed'],
  TiltContinuous: ['speed'],
  PanTiltSpeed: ['speed', 'duration'],
  ShutterStrobe: ['speed', 'duration'],
  StrobeSpeed: ['speed'],
  StrobeDuration: ['duration'],
  Intensity: ['brightness'],
  ColorIntensity: ['brightness'],
  ColorTemperature: ['colorTemperature'],
  WheelShake: ['shakeSpeed'],
  WheelSlotRotation: ['speed', 'angle'],
  WheelRotation: ['speed', 'angle'],
  Effect: ['speed', 'duration', 'parameter'],
  EffectSpeed: ['speed'],
  EffectDuration: ['duration'],
  EffectParameter: ['parameter'],
  SoundSensitivity: ['soundSensitivity'],
  BeamAngle: ['angle'],
  Focus: ['distance'],
  Zoom: ['angle'],
  Iris: ['openPercent'],
  IrisEffect: ['speed'],
  Frost: ['frostIntensity'],
  FrostEffect: ['speed'],
  Prism: ['speed', 'angle'],
  PrismRotation: ['speed', 'angle'],
  BladeInsertion: ['insertion'],
  BladeRotation: ['angle'],
  BladeSystemRotation: ['angle'],
  Fog: ['fogOutput'],
  FogOutput: ['fogOutput'],
  Rotation: ['speed', 'angle'],
  Speed: ['speed'],
  Time: ['time'],
  Maintenance: ['parameter', 'hold'],
};

export interface PhysicalRange {
  from: number;
  to: number;
  unit: string;
}

/** The physical range of a capability, or undefined when it has none (or units disagree). */
export function physicalRange(cap: UnknownRecord): PhysicalRange | undefined {
  const type = typeof cap.type === 'string' ? cap.type : '';
  for (const prop of PHYSICAL_PROPS[type] ?? []) {
    const r = readRange(cap, prop);
    if (!r) continue;
    if (r.from.unit !== r.to.unit) return undefined;
    return { from: round(r.from.value), to: round(r.to.value), unit: r.from.unit };
  }
  return undefined;
}

/** Parse an OFL DMX value: an integer (in the channel's value resolution) or a `"50%"` string. */
export function parseDmxValue(raw: unknown, maxRaw: number): number | undefined {
  const n = toNumber(raw);
  if (typeof raw === 'number') return n;
  if (typeof raw === 'string') {
    const m = /^(\d+(?:\.\d+)?)%$/.exec(raw.trim());
    if (m?.[1]) return Math.round((Number(m[1]) / 100) * maxRaw);
    return n;
  }
  return undefined;
}
