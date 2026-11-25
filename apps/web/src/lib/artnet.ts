import type { ArtnetDeviceView, ArtnetFix, ArtnetFlag, ArtnetPortView } from '@beacon/core';

/** The flags that belong to one device, worst first. */
export function flagsOfDevice(
  flags: readonly ArtnetFlag[],
  device: Pick<ArtnetDeviceView, 'id'>,
): ArtnetFlag[] {
  return flags.filter((flag) => flag.deviceId === device.id).sort(bySeverity);
}

/** Warnings before notices; the server's order otherwise. */
export function bySeverity(a: ArtnetFlag, b: ArtnetFlag): number {
  return rank(a) - rank(b);
}

function rank(flag: ArtnetFlag): number {
  return flag.severity === 'warning' ? 0 : 1;
}

/** The flags about one port of a device (a mismatch names it), for marking its row. */
export function flagsOfPort(
  flags: readonly ArtnetFlag[],
  device: Pick<ArtnetDeviceView, 'id'>,
  port: Pick<ArtnetPortView, 'number' | 'direction'>,
): ArtnetFlag[] {
  if (port.direction !== 'output') return [];
  return flags.filter((flag) => flag.deviceId === device.id && flag.port === port.number);
}

/** Whole seconds since the latest reply, counting on from the snapshot that reported `ageMs`. */
export function ageSeconds(ageMs: number, receivedAt: number, now: number): number {
  return Math.max(0, Math.round((ageMs + Math.max(0, now - receivedAt)) / 1000));
}

/** The name a device is shown under. */
export function deviceLabel(device: Pick<ArtnetDeviceView, 'shortName' | 'longName' | 'ip'>) {
  return device.shortName || device.longName || device.ip;
}

const STYLE_KEYS = {
  node: 'artnet.style.node',
  controller: 'artnet.style.controller',
  media: 'artnet.style.media',
  route: 'artnet.style.route',
  backup: 'artnet.style.backup',
  config: 'artnet.style.config',
  visual: 'artnet.style.visual',
} as const;

/** The label of a device style; an unfamiliar one reads "Unknown". */
export function styleKey(
  style: string,
): (typeof STYLE_KEYS)[keyof typeof STYLE_KEYS] | 'artnet.style.unknown' {
  return STYLE_KEYS[style as keyof typeof STYLE_KEYS] ?? 'artnet.style.unknown';
}

/** `0x00ff` for an OEM or ESTA code. */
export function hexCode(code: number): string {
  return `0x${code.toString(16).padStart(4, '0')}`;
}

/** The two ASCII initials an ESTA code stands for, when it is printable (`EN`), else null. */
export function estaInitials(code: number): string | null {
  const bytes = [code >> 8, code & 0xff];
  return bytes.every((b) => b >= 0x41 && b <= 0x7a) ? String.fromCharCode(...bytes) : null;
}

/**
 * Whether a fix changes a device (needs the confirmation) rather than Beacon's configuration.
 */
export function changesDevice(fix: ArtnetFix): boolean {
  return fix.kind === 'node-program';
}

/**
 * Net and sub-net are shared by the ports of one bind index: moving a port to another net or
 * sub-net moves its neighbors too. The numbers of those ports, for the confirmation.
 */
export function portsMovedWith(
  device: Pick<ArtnetDeviceView, 'ports'>,
  port: Pick<ArtnetPortView, 'bindIndex' | 'slot' | 'portAddress' | 'number'>,
  portAddress: number,
): number[] {
  const sameNetAndSub = (a: number, b: number) => a >> 4 === b >> 4;
  if (sameNetAndSub(port.portAddress, portAddress)) return [];
  return device.ports
    .filter(
      (other) =>
        other.direction === 'output' &&
        other.bindIndex === port.bindIndex &&
        other.number !== port.number,
    )
    .map((other) => other.number);
}
