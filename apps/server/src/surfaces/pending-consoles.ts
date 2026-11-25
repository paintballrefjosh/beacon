import type { IgnoredConsole, PendingConsole, PendingConsoles, Surface } from '@beacon/core';
import { detectTemplate } from '@beacon/surfaces';
import { matchPort, portKey } from './midi-driver.js';
import type { MidiPortList } from './midi-driver.js';

/** Ports every machine has that are not a console: ALSA's loopback and RtMidi's own virtual ports. */
const SYSTEM_PORT = /^(midi through|rtmidi)/i;

/** A port name as people read it: without ALSA's `client:port` numbers or Windows' port index. */
export function displayPortName(name: string): string {
  return name
    .replace(/\s+\d+:\d+$/, '')
    .replace(/^\d+-\s*/, '')
    .trim();
}

/**
 * The MIDI devices that are present but not set up: ports that no configured surface (enabled
 * or not) refers to, with a device's input and output paired by name into one entry. A device
 * counts as set up as soon as either of its ports belongs to a surface. Dismissed devices stay
 * in the list, flagged `ignored`, so the Consoles page can offer to take the dismissal back.
 */
export function pendingConsoles(
  ports: MidiPortList,
  surfaces: readonly Surface[],
  ignored: readonly IgnoredConsole[],
): PendingConsoles {
  const ignoredList = [...ignored];
  if (!ports.available) return { consoles: [], ignored: ignoredList };

  const claimed = (port: string, kind: 'input' | 'output'): boolean =>
    surfaces.some((surface) => {
      const wanted = kind === 'input' ? surface.midi?.inputName : surface.midi?.outputName;
      return wanted !== undefined && matchPort(wanted, [port]) >= 0;
    });

  interface Device {
    inputName?: string;
    outputName?: string;
    set: boolean;
  }
  const devices = new Map<string, Device>();
  const visit = (port: string, kind: 'input' | 'output') => {
    if (SYSTEM_PORT.test(port)) return;
    const key = portKey(port);
    const device = devices.get(key) ?? { set: false };
    if (kind === 'input') device.inputName = port;
    else device.outputName = port;
    if (claimed(port, kind)) device.set = true;
    devices.set(key, device);
  };
  for (const port of ports.inputs) visit(port, 'input');
  for (const port of ports.outputs) visit(port, 'output');

  const ignoredIds = new Set(ignoredList.map((entry) => entry.id));
  const consoles: PendingConsole[] = [];
  for (const [id, device] of devices) {
    if (device.set) continue;
    const portName = device.inputName ?? device.outputName ?? id;
    const template = detectTemplate(portName);
    consoles.push({
      id,
      name: displayPortName(portName),
      ...(device.inputName !== undefined ? { inputName: device.inputName } : {}),
      ...(device.outputName !== undefined ? { outputName: device.outputName } : {}),
      ...(template ? { templateId: template.id, templateName: template.name } : {}),
      ignored: ignoredIds.has(id),
    });
  }
  consoles.sort((a, b) => a.name.localeCompare(b.name));
  return { consoles, ignored: ignoredList };
}
