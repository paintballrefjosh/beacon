/**
 * RDM unique identifiers (ANSI E1.20 §5.2): a 16-bit ESTA manufacturer id and a 32-bit device id,
 * 48 bits in total, transmitted most significant byte first.
 *
 * Throughout Beacon a UID is the lower-case string `"mmmm:dddddddd"` (hex), e.g. `"7a70:00000001"`.
 * A UID also fits an IEEE double exactly (48 bits), so range arithmetic in discovery uses plain
 * numbers.
 */

/** `"7a70:00000001"`. */
export type RdmUid = string;

export interface RdmUidParts {
  manufacturerId: number;
  deviceId: number;
}

export const RDM_UID_LENGTH = 6;
/** All devices: `ffff:ffffffff`. */
export const RDM_BROADCAST_UID: RdmUid = 'ffff:ffffffff';
/** Highest UID a device can have (`ffff:fffffffe`); the all-ones UID is the broadcast address. */
export const RDM_MAX_DEVICE_UID = 0xffff_ffff_fffe;

const UID_PATTERN = /^([0-9a-f]{4}):([0-9a-f]{8})$/i;

export function isValidUid(value: string): boolean {
  return UID_PATTERN.test(value);
}

export function parseUid(uid: RdmUid): RdmUidParts {
  const match = UID_PATTERN.exec(uid);
  if (!match) throw new RangeError(`Invalid RDM UID "${uid}" (expected "mmmm:dddddddd" hex)`);
  return { manufacturerId: parseInt(match[1] ?? '', 16), deviceId: parseInt(match[2] ?? '', 16) };
}

export function formatUid(parts: RdmUidParts): RdmUid {
  const { manufacturerId, deviceId } = parts;
  if (!Number.isInteger(manufacturerId) || manufacturerId < 0 || manufacturerId > 0xffff) {
    throw new RangeError(`Invalid RDM manufacturer id ${manufacturerId}`);
  }
  if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > 0xffff_ffff) {
    throw new RangeError(`Invalid RDM device id ${deviceId}`);
  }
  return `${manufacturerId.toString(16).padStart(4, '0')}:${deviceId.toString(16).padStart(8, '0')}`;
}

/** The 48-bit UID as a number (manufacturer id in the high 16 bits). */
export function uidToNumber(uid: RdmUid): number {
  const { manufacturerId, deviceId } = parseUid(uid);
  return manufacturerId * 0x1_0000_0000 + deviceId;
}

export function uidFromNumber(value: number): RdmUid {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff_ffff) {
    throw new RangeError(`Invalid RDM UID value ${value}`);
  }
  return formatUid({
    manufacturerId: Math.floor(value / 0x1_0000_0000),
    deviceId: value % 0x1_0000_0000,
  });
}

/** Canonical (lower-case) form; throws on malformed input. */
export function normalizeUid(uid: RdmUid): RdmUid {
  return formatUid(parseUid(uid));
}

export function compareUids(a: RdmUid, b: RdmUid): number {
  return uidToNumber(a) - uidToNumber(b);
}

/** `mmmm:ffffffff`: every device of one manufacturer. */
export function manufacturerBroadcastUid(manufacturerId: number): RdmUid {
  return formatUid({ manufacturerId, deviceId: 0xffff_ffff });
}

/** True for `ffff:ffffffff` and `mmmm:ffffffff` (no response is returned to these). */
export function isBroadcastUid(uid: RdmUid): boolean {
  return parseUid(uid).deviceId === 0xffff_ffff;
}

/** Whether `uid` is addressed by a request sent to `destination` (unicast, broadcast, vendorcast). */
export function uidMatchesDestination(uid: RdmUid, destination: RdmUid): boolean {
  const u = parseUid(uid);
  const d = parseUid(destination);
  if (d.deviceId !== 0xffff_ffff) {
    return u.manufacturerId === d.manufacturerId && u.deviceId === d.deviceId;
  }
  return d.manufacturerId === 0xffff || d.manufacturerId === u.manufacturerId;
}

export function writeUid(into: Uint8Array, offset: number, uid: RdmUid): void {
  const { manufacturerId, deviceId } = parseUid(uid);
  into[offset] = (manufacturerId >>> 8) & 0xff;
  into[offset + 1] = manufacturerId & 0xff;
  into[offset + 2] = (deviceId >>> 24) & 0xff;
  into[offset + 3] = (deviceId >>> 16) & 0xff;
  into[offset + 4] = (deviceId >>> 8) & 0xff;
  into[offset + 5] = deviceId & 0xff;
}

export function readUid(from: Uint8Array, offset: number): RdmUid {
  if (offset + RDM_UID_LENGTH > from.length) throw new RangeError('UID truncated');
  const b = (i: number): number => from[offset + i] ?? 0;
  return formatUid({
    manufacturerId: (b(0) << 8) | b(1),
    deviceId: ((b(2) << 24) | (b(3) << 16) | (b(4) << 8) | b(5)) >>> 0,
  });
}

export function uidToBytes(uid: RdmUid): Uint8Array {
  const out = new Uint8Array(RDM_UID_LENGTH);
  writeUid(out, 0, uid);
  return out;
}
