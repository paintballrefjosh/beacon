import type { Capability, Wheel } from '@beacon/core';
import { physicalRange } from './ofl-entities.js';
import { cleanText, isRecord, scaleRange, slugify, truncate, maxDmx } from '../util.js';
import type { UnknownRecord } from '../util.js';

/** Split `PrismRotation` into `Prism rotation`. */
export function words(camel: string): string {
  const spaced = camel.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? cleanText(value) : undefined;
}

/** The wheel a capability refers to: its `wheel` property (first entry of an array) or the channel name. */
export function capabilityWheelName(cap: UnknownRecord, channelName: string): string {
  const w = cap.wheel;
  if (typeof w === 'string') return w;
  if (Array.isArray(w) && typeof w[0] === 'string') return w[0];
  return channelName;
}

function slotNumbers(cap: UnknownRecord): { from: number; to: number } | undefined {
  if (typeof cap.slotNumber === 'number') return { from: cap.slotNumber, to: cap.slotNumber };
  if (typeof cap.slotNumberStart === 'number' && typeof cap.slotNumberEnd === 'number') {
    return { from: cap.slotNumberStart, to: cap.slotNumberEnd };
  }
  return undefined;
}

function slotIndexOf(slotNumber: number, slotCount: number): number {
  return (((Math.floor(slotNumber) - 1) % slotCount) + slotCount) % slotCount;
}

/** Display name for an OFL capability (comment-aware; no OFL name generator is reproduced). */
function baseName(
  cap: UnknownRecord,
  channelName: string,
  wheel: Wheel | undefined,
): { name: string; generic: boolean } {
  const type = typeof cap.type === 'string' ? cap.type : 'Generic';
  switch (type) {
    case 'NoFunction':
      return { name: 'No function', generic: true };
    case 'Generic':
    case 'Maintenance':
      return { name: words(type), generic: true };
    case 'ShutterStrobe': {
      const effect = str(cap.shutterEffect) ?? 'Strobe';
      return {
        name: effect === 'Open' || effect === 'Closed' ? effect : words(effect),
        generic: false,
      };
    }
    case 'ColorIntensity':
      return { name: str(cap.color) ?? 'Color intensity', generic: false };
    case 'ColorPreset': {
      const colors = Array.isArray(cap.colors)
        ? cap.colors.filter((c) => typeof c === 'string')
        : [];
      return colors.length > 0
        ? { name: colors.join(' + '), generic: false }
        : { name: 'Color preset', generic: true };
    }
    case 'Effect': {
      const n = str(cap.effectName) ?? str(cap.effectPreset);
      return n ? { name: n, generic: false } : { name: 'Effect', generic: true };
    }
    case 'IrisEffect':
    case 'FrostEffect': {
      const n = str(cap.effectName);
      return { name: n ? `${words(type)}: ${n}` : words(type), generic: false };
    }
    case 'WheelSlot':
    case 'WheelShake':
    case 'WheelSlotRotation': {
      const nums = slotNumbers(cap);
      const slots = wheel?.slots;
      if (nums && slots && slots.length > 0) {
        const a = slots[slotIndexOf(nums.from, slots.length)]?.name ?? `Slot ${nums.from}`;
        const b = slots[slotIndexOf(nums.to, slots.length)]?.name ?? `Slot ${nums.to}`;
        const fractional = !Number.isInteger(nums.from) && nums.from === nums.to;
        let slotName = nums.from === nums.to ? a : `${a} → ${b}`;
        if (fractional) {
          const next = slots[slotIndexOf(nums.from + 1, slots.length)]?.name ?? '';
          slotName = `${a}/${next}`;
        }
        if (type === 'WheelSlot') return { name: slotName, generic: false };
        return { name: `${words(type)} (${slotName})`, generic: false };
      }
      if (nums) return { name: `${words(type)} slot ${nums.from}`, generic: false };
      return { name: words(type), generic: false };
    }
    case 'BladeInsertion':
    case 'BladeRotation': {
      const blade = cap.blade;
      return {
        name: `${words(type)}${typeof blade === 'string' || typeof blade === 'number' ? ` ${blade}` : ''}`,
        generic: false,
      };
    }
    case 'Fog': {
      const t = str(cap.fogType);
      return { name: t ?? 'Fog', generic: false };
    }
    case 'FogType':
      return { name: str(cap.fogType) ?? 'Fog type', generic: false };
    default:
      return { name: words(type) || channelName, generic: false };
  }
}

export function capabilityKind(cap: UnknownRecord, wheel: Wheel | undefined): Capability['kind'] {
  const type = typeof cap.type === 'string' ? cap.type : '';
  switch (type) {
    case 'ShutterStrobe': {
      const e = cap.shutterEffect;
      if (e === 'Open') return 'open';
      if (e === 'Closed') return 'closed';
      return 'strobe';
    }
    case 'WheelSlot': {
      const nums = slotNumbers(cap);
      const slot =
        nums && wheel ? wheel.slots[slotIndexOf(nums.from, wheel.slots.length)] : undefined;
      if (slot?.name === 'Open') return 'open';
      if (slot?.name === 'Closed') return 'closed';
      return 'slot';
    }
    case 'WheelShake':
    case 'WheelSlotRotation':
    case 'WheelRotation':
    case 'PanContinuous':
    case 'TiltContinuous':
    case 'PrismRotation':
    case 'BladeRotation':
    case 'BladeSystemRotation':
    case 'Rotation':
      return 'rotation';
    case 'Effect':
    case 'EffectSpeed':
    case 'EffectDuration':
    case 'EffectParameter':
    case 'IrisEffect':
    case 'FrostEffect':
      return 'effect';
    case 'ColorPreset':
      return 'macro';
    case 'Maintenance': {
      const hay = `${str(cap.comment) ?? ''}`.toLowerCase();
      return /reset|home/.test(hay) ? 'reset' : 'other';
    }
    case 'NoFunction':
      return 'other';
    default:
      return 'generic';
  }
}

export interface OflCapabilityContext {
  channelName: string;
  /** Bytes in which the OFL `dmxRange` values are expressed. */
  valueBytes: number;
  /** Bytes of the Beacon channel in the mode being built. */
  bytes: number;
  wheels: ReadonlyMap<string, Wheel>;
}

/** Convert one OFL capability (already normalized to carry a `dmxRange`) to a core capability. */
export function convertCapability(
  cap: UnknownRecord,
  ctx: OflCapabilityContext,
  usedIds: Set<string>,
): Capability {
  const range = cap.dmxRange;
  const [rawFrom, rawTo] =
    Array.isArray(range) && typeof range[0] === 'number' && typeof range[1] === 'number'
      ? [range[0], range[1]]
      : [0, maxDmx(ctx.valueBytes)];
  let [dmxFrom, dmxTo] = scaleRange(rawFrom, rawTo, ctx.valueBytes, ctx.bytes);
  const top = maxDmx(ctx.bytes);
  dmxFrom = Math.min(Math.max(0, dmxFrom), top);
  dmxTo = Math.min(Math.max(dmxFrom, dmxTo), top);

  const type = typeof cap.type === 'string' ? cap.type : '';
  const wheelName = capabilityWheelName(cap, ctx.channelName);
  const wheel = ctx.wheels.get(wheelName);
  const { name: base, generic } = baseName(cap, ctx.channelName, wheel);
  const comment = str(cap.comment);
  let name = comment ? (generic ? comment : `${base} (${comment})`) : base;
  name = truncate(name, 200) || 'Capability';

  let id = slugify(name, 60, 'cap');
  if (usedIds.has(id)) {
    let n = 2;
    while (usedIds.has(`${id}-${n}`)) n++;
    id = `${id}-${n}`;
  }
  usedIds.add(id);

  const out: Capability = {
    id,
    name,
    kind: capabilityKind(cap, wheel),
    dmxFrom,
    dmxTo,
  };

  const phys = physicalRange(cap);
  if (phys) {
    out.physicalFrom = phys.from;
    out.physicalTo = phys.to;
    if (phys.unit) out.physicalUnit = phys.unit;
  }

  const wheelTypes = new Set(['WheelSlot', 'WheelShake', 'WheelSlotRotation', 'WheelRotation']);
  if (wheelTypes.has(type) && wheel) {
    const nums = slotNumbers(cap);
    // A wheel id is only meaningful if the profile exports that wheel; the caller guarantees it.
    out.wheelId = wheelId(wheelName, ctx.wheels);
    if (nums) out.slotIndex = slotIndexOf(nums.from, wheel.slots.length);
  }
  return out;
}

/** Wheel ids are keyed by wheel name in the lookup map; this returns the profile-local id. */
function wheelId(name: string, wheels: ReadonlyMap<string, Wheel>): string | undefined {
  return wheels.get(name)?.id;
}

export function isPlainSingleCapability(cap: UnknownRecord): boolean {
  if (!isRecord(cap)) return false;
  const type = cap.type;
  if (type !== 'Intensity' && type !== 'ColorIntensity') return false;
  return !('brightness' in cap) && !('brightnessStart' in cap) && !cap.comment;
}
