/**
 * Finding Enttec DMX USB Pro / DMXking ultraDMX widgets among the serial ports, and opening a
 * port with the settings the widget expects. `serialport` (a native module) is loaded lazily so
 * importing `@beacon/protocols` never loads it unless USB DMX is actually used.
 */
import type { SerialPortLike } from './usb-pro.js';

/** FTDI's USB vendor id; the DMX USB Pro and the ultraDMX family use the FT245/FT232 (product 6001). */
export const FTDI_VENDOR_ID = '0403';
export const FTDI_PRODUCT_ID = '6001';

/** Manufacturer / product strings seen on Enttec and DMXking widgets (matched case-insensitively). */
const KNOWN_STRINGS = ['enttec', 'dmx usb pro', 'dmxking', 'ultradmx'];

/** The fields of `serialport`'s `PortInfo` that matter here. */
export interface SerialPortInfo {
  path: string;
  manufacturer?: string | undefined;
  serialNumber?: string | undefined;
  pnpId?: string | undefined;
  locationId?: string | undefined;
  productId?: string | undefined;
  vendorId?: string | undefined;
  friendlyName?: string | undefined;
}

export interface EnttecDeviceInfo extends SerialPortInfo {
  /**
   * `known`: a vendor string says Enttec / DMXking. `ftdi`: only the generic FTDI id matched, which
   * Arduino boards and many other adapters share: let the user pick between several.
   */
  match: 'known' | 'ftdi';
}

function normalizeId(id: string | undefined): string {
  return (id ?? '').toLowerCase().replace(/^0x/, '').padStart(4, '0');
}

/** Classify a serial port; null when it cannot be a DMX USB widget. */
export function classifyEnttecPort(info: SerialPortInfo): EnttecDeviceInfo | null {
  const haystack = [info.manufacturer, info.pnpId, info.friendlyName]
    .filter((s): s is string => typeof s === 'string')
    .join(' ')
    .toLowerCase();
  const known = KNOWN_STRINGS.some((s) => haystack.includes(s));
  const ftdi =
    normalizeId(info.vendorId) === FTDI_VENDOR_ID &&
    normalizeId(info.productId) === FTDI_PRODUCT_ID;
  if (known) return { ...info, match: 'known' };
  if (ftdi) return { ...info, match: 'ftdi' };
  return null;
}

export type SerialPortLister = () => Promise<SerialPortInfo[]>;

async function listSerialPorts(): Promise<SerialPortInfo[]> {
  const { SerialPort } = await import('serialport');
  return await SerialPort.list();
}

/**
 * Serial ports that look like an Enttec/DMXking widget, `known` ones first. `lister` is for tests;
 * it defaults to `SerialPort.list()`.
 */
export async function listEnttecDevices(
  lister: SerialPortLister = listSerialPorts,
): Promise<EnttecDeviceInfo[]> {
  const found: EnttecDeviceInfo[] = [];
  for (const info of await lister()) {
    const device = classifyEnttecPort(info);
    if (device) found.push(device);
  }
  return found.sort((a, b) => (a.match === b.match ? 0 : a.match === 'known' ? -1 : 1));
}

/** Open `path` at 57600 8N1 (what the widget expects). */
export async function openEnttecSerialPort(path: string): Promise<SerialPortLike> {
  const { SerialPort } = await import('serialport');
  const port = new SerialPort({
    path,
    baudRate: 57600,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    autoOpen: false,
  });
  await new Promise<void>((resolve, reject) => {
    port.open((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return port;
}
