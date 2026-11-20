import { listEnttecDevices } from '@beacon/protocols';
import type { EnttecDeviceInfo, SerialPortLister } from '@beacon/protocols';
import type { SerialDevice, SerialDevices } from '@beacon/core';

/** Lists the serial ports that look like USB DMX widgets. Injectable so tests need no hardware. */
export type SerialLister = () => Promise<SerialDevices>;

/** Which widget family a serial port is, from the strings the USB descriptor carries. */
export function classifySerialDevice(device: EnttecDeviceInfo): SerialDevice['kind'] {
  const text = [device.manufacturer, device.pnpId, device.friendlyName]
    .filter((s): s is string => typeof s === 'string')
    .join(' ')
    .toLowerCase();
  if (text.includes('dmxking') || text.includes('ultradmx')) return 'dmxking';
  if (text.includes('mk2') || text.includes('mk 2')) return 'enttec-pro-mk2';
  if (text.includes('enttec') || text.includes('dmx usb pro')) return 'enttec-pro';
  return 'unknown';
}

/** `GET /hardware/serial` over the real serial ports (`lister` is for tests). */
export async function listSerialDevices(lister?: SerialPortLister): Promise<SerialDevices> {
  try {
    const found = await listEnttecDevices(lister);
    return {
      available: true,
      devices: found.map((device) => ({
        path: device.path,
        ...(device.serialNumber !== undefined ? { serialNumber: device.serialNumber } : {}),
        ...(device.manufacturer !== undefined ? { manufacturer: device.manufacturer } : {}),
        kind: classifySerialDevice(device),
      })),
    };
  } catch (error) {
    return {
      available: false,
      error: `Serial ports are not available: ${error instanceof Error ? error.message : String(error)}`,
      devices: [],
    };
  }
}
