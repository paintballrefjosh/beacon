/**
 * RDM parameter ids and typed request builders / response parsers (ANSI E1.20 §10).
 *
 * Every builder in {@link RdmCommands} returns an {@link RdmCommand}: the command class, PID and
 * parameter data to send, plus a `parse` function for the parameter data of the ACK response.
 * Multi-byte fields are big-endian.
 */
import { RDM_UID_LENGTH, readUid, uidToBytes, type RdmUid } from './uid.js';

export const RDM_PID = {
  discUniqueBranch: 0x0001,
  discMute: 0x0002,
  discUnMute: 0x0003,
  proxiedDevices: 0x0010,
  proxiedDeviceCount: 0x0011,
  commsStatus: 0x0015,
  queuedMessage: 0x0020,
  statusMessages: 0x0030,
  statusIdDescription: 0x0031,
  clearStatusId: 0x0032,
  supportedParameters: 0x0050,
  parameterDescription: 0x0051,
  deviceInfo: 0x0060,
  productDetailIdList: 0x0070,
  deviceModelDescription: 0x0080,
  manufacturerLabel: 0x0081,
  deviceLabel: 0x0082,
  factoryDefaults: 0x0090,
  softwareVersionLabel: 0x00c0,
  dmxPersonality: 0x00e0,
  dmxPersonalityDescription: 0x00e1,
  dmxStartAddress: 0x00f0,
  slotInfo: 0x0120,
  slotDescription: 0x0121,
  defaultSlotValue: 0x0122,
  sensorDefinition: 0x0200,
  sensorValue: 0x0201,
  recordSensors: 0x0202,
  deviceHours: 0x0400,
  lampHours: 0x0401,
  lampStrikes: 0x0402,
  lampState: 0x0403,
  lampOnMode: 0x0404,
  devicePowerCycles: 0x0405,
  identifyDevice: 0x1000,
  resetDevice: 0x1001,
  powerState: 0x1010,
} as const;

/** Thrown when response parameter data is shorter or otherwise different than the PID defines. */
export class RdmParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RdmParseError';
  }
}

export interface RdmCommand<T> {
  commandClass: 'get' | 'set' | 'discovery';
  pid: number;
  data: Uint8Array;
  parse(data: Uint8Array): T;
}

// --- byte helpers ---------------------------------------------------------------------------

function need(data: Uint8Array, length: number, what: string): void {
  if (data.length < length) {
    throw new RdmParseError(`${what}: expected at least ${length} bytes, got ${data.length}`);
  }
}
const u8 = (d: Uint8Array, o: number): number => d[o] ?? 0;
const u16 = (d: Uint8Array, o: number): number => ((d[o] ?? 0) << 8) | (d[o + 1] ?? 0);
const s16 = (d: Uint8Array, o: number): number => (u16(d, o) << 16) >> 16;
const u32 = (d: Uint8Array, o: number): number =>
  (((d[o] ?? 0) << 24) | ((d[o + 1] ?? 0) << 16) | ((d[o + 2] ?? 0) << 8) | (d[o + 3] ?? 0)) >>> 0;

function checkU8(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xff)
    throw new RangeError(`Invalid ${what}`);
}
function checkU16(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff)
    throw new RangeError(`Invalid ${what}`);
}

export const RDM_LABEL_MAX_LENGTH = 32;

/** ASCII text, terminated by the first NUL (or the end of the data). */
export function parseRdmText(data: Uint8Array): string {
  let end = data.indexOf(0);
  if (end === -1) end = data.length;
  let out = '';
  for (let i = 0; i < end; i++) {
    const c = data[i] ?? 0;
    out += c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : '?';
  }
  return out.trimEnd();
}

/** Printable ASCII, at most `max` bytes; other characters become `?`. */
export function encodeRdmText(text: string, max = RDM_LABEL_MAX_LENGTH): Uint8Array {
  const out: number[] = [];
  for (const ch of text.slice(0, max)) {
    const c = ch.codePointAt(0) ?? 0x3f;
    out.push(c >= 0x20 && c < 0x7f ? c : 0x3f);
  }
  return Uint8Array.from(out.slice(0, max));
}

const EMPTY = new Uint8Array(0);

function command<T>(
  commandClass: RdmCommand<T>['commandClass'],
  pid: number,
  data: Uint8Array,
  parse: (data: Uint8Array) => T,
): RdmCommand<T> {
  return { commandClass, pid, data, parse };
}
const none = (): void => undefined;

// --- response types -------------------------------------------------------------------------

export interface RdmDeviceInfo {
  /** E1.20 protocol version, 0x0100 for 1.0. */
  protocolVersion: number;
  modelId: number;
  productCategory: number;
  softwareVersionId: number;
  /** Number of DMX slots the current personality uses. */
  footprint: number;
  /** 1-based current personality. */
  personalityCurrent: number;
  personalityCount: number;
  /** 1..512, or 0 when the device has no DMX footprint (wire value 0xFFFF). */
  startAddress: number;
  subDeviceCount: number;
  sensorCount: number;
}

export interface RdmMuteResponse {
  controlField: number;
  managedProxy: boolean;
  subDevice: boolean;
  bootLoader: boolean;
  proxiedDevice: boolean;
  bindingUid?: RdmUid;
}

export interface RdmPersonality {
  index: number;
  footprint: number;
  description: string;
}

export interface RdmSensorDefinition {
  sensor: number;
  type: number;
  unit: number;
  prefix: number;
  rangeMin: number;
  rangeMax: number;
  normalMin: number;
  normalMax: number;
  recordedValueSupport: boolean;
  lowHighSupport: boolean;
  description: string;
}

export interface RdmSensorValue {
  sensor: number;
  present: number;
  lowest: number;
  highest: number;
  recorded: number;
}

export interface RdmParameterDescription {
  pid: number;
  pdlSize: number;
  dataType: number;
  commandClass: number;
  type: number;
  unit: number;
  prefix: number;
  minValid: number;
  maxValid: number;
  defaultValue: number;
  description: string;
}

export const RDM_STATUS_TYPE = {
  none: 0x00,
  getLastMessage: 0x01,
  advisory: 0x02,
  warning: 0x03,
  error: 0x04,
  advisoryCleared: 0x12,
  warningCleared: 0x13,
  errorCleared: 0x14,
} as const;

export interface RdmStatusMessage {
  subDevice: number;
  statusType: number;
  /** `'advisory' | 'warning' | 'error' | 'advisoryCleared' | ...`, or the number as a string. */
  statusTypeName: string;
  messageId: number;
  value1: number;
  value2: number;
  /** Text for the standard (< 0x8000) message ids; manufacturer ids have no generic text. */
  description?: string;
}

const STATUS_TYPE_NAMES = new Map<number, string>(
  Object.entries(RDM_STATUS_TYPE).map(([name, value]) => [value, name]),
);

const STATUS_MESSAGE_TEXT: Record<number, string> = {
  0x0001: 'Calibration failed',
  0x0002: 'Sensor not found',
  0x0003: 'Sensor always on',
  0x0004: 'Lamp doused',
  0x0005: 'Lamp strike',
  0x0010: 'Over temperature',
  0x0011: 'Under temperature',
  0x0012: 'Sensor out of range',
  0x0020: 'Phase over voltage',
  0x0021: 'Phase under voltage',
  0x0022: 'Phase over current',
  0x0023: 'Phase under current',
  0x0024: 'Phase',
  0x0025: 'Phase error',
  0x0026: 'Amps',
  0x0027: 'Volts',
  0x0030: 'Dimmer slot occupied',
  0x0031: 'Breaker trip',
  0x0032: 'Watts',
  0x0033: 'Dimmer failure',
  0x0034: 'Dimmer panic mode',
  0x0040: 'Ready',
  0x0041: 'Not ready',
  0x0042: 'Low fluid',
};

const SENSOR_TYPE_NAMES: Record<number, string> = {
  0x00: 'temperature',
  0x01: 'voltage',
  0x02: 'current',
  0x03: 'frequency',
  0x04: 'resistance',
  0x05: 'power',
  0x06: 'mass',
  0x07: 'length',
  0x08: 'area',
  0x09: 'volume',
  0x0a: 'density',
  0x0b: 'velocity',
  0x0c: 'acceleration',
  0x0d: 'force',
  0x0e: 'energy',
  0x0f: 'pressure',
  0x10: 'time',
  0x11: 'angle',
  0x12: 'position x',
  0x13: 'position y',
  0x14: 'position z',
  0x15: 'angular velocity',
  0x16: 'luminous intensity',
  0x17: 'luminous flux',
  0x18: 'illuminance',
  0x19: 'chrominance red',
  0x1a: 'chrominance green',
  0x1b: 'chrominance blue',
  0x1c: 'contacts',
  0x1d: 'memory',
  0x1e: 'items',
  0x1f: 'humidity',
  0x20: 'counter 16 bit',
  0x7f: 'other',
};

const SENSOR_UNIT_SYMBOLS: Record<number, string> = {
  0x00: '',
  0x01: '°C',
  0x02: 'V DC',
  0x03: 'V AC peak',
  0x04: 'V AC RMS',
  0x05: 'A DC',
  0x06: 'A AC peak',
  0x07: 'A AC RMS',
  0x08: 'Hz',
  0x09: 'Ω',
  0x0a: 'W',
  0x0b: 'kg',
  0x0c: 'm',
  0x0d: 'm²',
  0x0e: 'm³',
  0x0f: 'kg/m³',
  0x10: 'm/s',
  0x11: 'm/s²',
  0x12: 'N',
  0x13: 'J',
  0x14: 'Pa',
  0x15: 's',
  0x16: '°',
  0x17: 'sr',
  0x18: 'cd',
  0x19: 'lm',
  0x1a: 'lx',
  0x1b: 'IRE',
  0x1c: 'B',
};

export function sensorTypeName(type: number): string {
  return SENSOR_TYPE_NAMES[type] ?? `type ${type}`;
}
export function sensorUnitSymbol(unit: number): string {
  return SENSOR_UNIT_SYMBOLS[unit] ?? `unit ${unit}`;
}

/** Decimal exponent of a sensor prefix code (milli = -3, kilo = 3, ...). */
export function sensorPrefixExponent(prefix: number): number {
  if (prefix === 0) return 0;
  if (prefix >= 0x01 && prefix <= 0x03) return -prefix; // deci, centi, milli
  if (prefix >= 0x04 && prefix <= 0x0a) return -3 * (prefix - 2); // micro .. yocto
  if (prefix === 0x11) return 1; // deca
  if (prefix === 0x12) return 2; // hecto
  if (prefix >= 0x13 && prefix <= 0x1a) return 3 * (prefix - 0x12); // kilo .. yotta
  return 0;
}

/** Scale a raw sensor reading by its definition's prefix (e.g. milli-volts -> volts). */
export function scaleSensorReading(
  raw: number,
  definition: Pick<RdmSensorDefinition, 'prefix'>,
): number {
  return raw * Math.pow(10, sensorPrefixExponent(definition.prefix));
}

// --- parsers --------------------------------------------------------------------------------

export function parseDeviceInfo(data: Uint8Array): RdmDeviceInfo {
  need(data, 19, 'DEVICE_INFO');
  const address = u16(data, 14);
  return {
    protocolVersion: u16(data, 0),
    modelId: u16(data, 2),
    productCategory: u16(data, 4),
    softwareVersionId: u32(data, 6),
    footprint: u16(data, 10),
    personalityCurrent: u8(data, 12),
    personalityCount: u8(data, 13),
    startAddress: address === 0xffff ? 0 : address,
    subDeviceCount: u16(data, 16),
    sensorCount: u8(data, 18),
  };
}

/** Encode a DEVICE_INFO response (used by the simulator). */
export function encodeDeviceInfo(info: RdmDeviceInfo): Uint8Array {
  const d = new Uint8Array(19);
  const put16 = (o: number, v: number): void => {
    d[o] = (v >>> 8) & 0xff;
    d[o + 1] = v & 0xff;
  };
  put16(0, info.protocolVersion);
  put16(2, info.modelId);
  put16(4, info.productCategory);
  d[6] = (info.softwareVersionId >>> 24) & 0xff;
  d[7] = (info.softwareVersionId >>> 16) & 0xff;
  d[8] = (info.softwareVersionId >>> 8) & 0xff;
  d[9] = info.softwareVersionId & 0xff;
  put16(10, info.footprint);
  d[12] = info.personalityCurrent;
  d[13] = info.personalityCount;
  put16(14, info.startAddress === 0 ? 0xffff : info.startAddress);
  put16(16, info.subDeviceCount);
  d[18] = info.sensorCount;
  return d;
}

export function parseMuteResponse(data: Uint8Array): RdmMuteResponse {
  need(data, 2, 'DISC_MUTE');
  const control = u16(data, 0);
  const response: RdmMuteResponse = {
    controlField: control,
    managedProxy: (control & 0x01) !== 0,
    subDevice: (control & 0x02) !== 0,
    bootLoader: (control & 0x04) !== 0,
    proxiedDevice: (control & 0x08) !== 0,
  };
  if (data.length >= 2 + RDM_UID_LENGTH) response.bindingUid = readUid(data, 2);
  return response;
}

export function parseSupportedParameters(data: Uint8Array): number[] {
  const pids: number[] = [];
  for (let i = 0; i + 1 < data.length; i += 2) pids.push(u16(data, i));
  return pids;
}

export function parsePersonalityState(data: Uint8Array): { current: number; count: number } {
  need(data, 2, 'DMX_PERSONALITY');
  return { current: u8(data, 0), count: u8(data, 1) };
}

export function parsePersonalityDescription(data: Uint8Array): RdmPersonality {
  need(data, 3, 'DMX_PERSONALITY_DESCRIPTION');
  return {
    index: u8(data, 0),
    footprint: u16(data, 1),
    description: parseRdmText(data.subarray(3)),
  };
}

export function parseSensorDefinition(data: Uint8Array): RdmSensorDefinition {
  need(data, 13, 'SENSOR_DEFINITION');
  const support = u8(data, 12);
  return {
    sensor: u8(data, 0),
    type: u8(data, 1),
    unit: u8(data, 2),
    prefix: u8(data, 3),
    rangeMin: s16(data, 4),
    rangeMax: s16(data, 6),
    normalMin: s16(data, 8),
    normalMax: s16(data, 10),
    recordedValueSupport: (support & 0x01) !== 0,
    lowHighSupport: (support & 0x02) !== 0,
    description: parseRdmText(data.subarray(13)),
  };
}

export function parseSensorValue(data: Uint8Array): RdmSensorValue {
  need(data, 9, 'SENSOR_VALUE');
  return {
    sensor: u8(data, 0),
    present: s16(data, 1),
    lowest: s16(data, 3),
    highest: s16(data, 5),
    recorded: s16(data, 7),
  };
}

export function parseParameterDescription(data: Uint8Array): RdmParameterDescription {
  need(data, 20, 'PARAMETER_DESCRIPTION');
  return {
    pid: u16(data, 0),
    pdlSize: u8(data, 2),
    dataType: u8(data, 3),
    commandClass: u8(data, 4),
    type: u8(data, 5),
    unit: u8(data, 6),
    prefix: u8(data, 7),
    minValid: u32(data, 8),
    maxValid: u32(data, 12),
    defaultValue: u32(data, 16),
    description: parseRdmText(data.subarray(20)),
  };
}

export function parseStatusMessages(data: Uint8Array): RdmStatusMessage[] {
  const out: RdmStatusMessage[] = [];
  for (let i = 0; i + 9 <= data.length; i += 9) {
    const statusType = u8(data, i + 2);
    const messageId = u16(data, i + 3);
    const message: RdmStatusMessage = {
      subDevice: u16(data, i),
      statusType,
      statusTypeName: STATUS_TYPE_NAMES.get(statusType) ?? String(statusType),
      messageId,
      value1: s16(data, i + 5),
      value2: s16(data, i + 7),
    };
    const description = STATUS_MESSAGE_TEXT[messageId];
    if (description !== undefined) message.description = description;
    out.push(message);
  }
  return out;
}

const parseU32 =
  (what: string) =>
  (data: Uint8Array): number => {
    need(data, 4, what);
    return u32(data, 0);
  };

function parseU8(what: string): (data: Uint8Array) => number {
  return (data) => {
    need(data, 1, what);
    return u8(data, 0);
  };
}

function parseU16(what: string): (data: Uint8Array) => number {
  return (data) => {
    need(data, 2, what);
    return u16(data, 0);
  };
}

/** Format the 32-bit SOFTWARE_VERSION_ID as `major.minor.patch.build` bytes. */
export function formatSoftwareVersionId(id: number): string {
  return [(id >>> 24) & 0xff, (id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff].join('.');
}

// --- builders -------------------------------------------------------------------------------

/** Typed request builders. `get*` use command class GET, `set*` use SET. */
export const RdmCommands = {
  /** DISC_MUTE (unicast gets a response; broadcast does not). */
  discMute: () => command('discovery', RDM_PID.discMute, EMPTY, parseMuteResponse),
  discUnMute: () => command('discovery', RDM_PID.discUnMute, EMPTY, parseMuteResponse),

  getSupportedParameters: () =>
    command('get', RDM_PID.supportedParameters, EMPTY, parseSupportedParameters),
  getParameterDescription: (pid: number) => {
    checkU16(pid, 'PID');
    return command(
      'get',
      RDM_PID.parameterDescription,
      Uint8Array.of(pid >>> 8, pid & 0xff),
      parseParameterDescription,
    );
  },

  getDeviceInfo: () => command('get', RDM_PID.deviceInfo, EMPTY, parseDeviceInfo),
  getDeviceModelDescription: () =>
    command('get', RDM_PID.deviceModelDescription, EMPTY, parseRdmText),
  getManufacturerLabel: () => command('get', RDM_PID.manufacturerLabel, EMPTY, parseRdmText),
  getDeviceLabel: () => command('get', RDM_PID.deviceLabel, EMPTY, parseRdmText),
  setDeviceLabel: (label: string) =>
    command('set', RDM_PID.deviceLabel, encodeRdmText(label), none),
  getSoftwareVersionLabel: () => command('get', RDM_PID.softwareVersionLabel, EMPTY, parseRdmText),

  getDmxPersonality: () => command('get', RDM_PID.dmxPersonality, EMPTY, parsePersonalityState),
  setDmxPersonality: (personality: number) => {
    checkU8(personality, 'personality');
    return command('set', RDM_PID.dmxPersonality, Uint8Array.of(personality), none);
  },
  getDmxPersonalityDescription: (personality: number) => {
    checkU8(personality, 'personality');
    return command(
      'get',
      RDM_PID.dmxPersonalityDescription,
      Uint8Array.of(personality),
      parsePersonalityDescription,
    );
  },

  getDmxStartAddress: () =>
    command('get', RDM_PID.dmxStartAddress, EMPTY, (data) => {
      const address = parseU16('DMX_START_ADDRESS')(data);
      return address === 0xffff ? 0 : address;
    }),
  setDmxStartAddress: (address: number) => {
    if (!Number.isInteger(address) || address < 1 || address > 512) {
      throw new RangeError('DMX start address must be 1..512');
    }
    return command(
      'set',
      RDM_PID.dmxStartAddress,
      Uint8Array.of(address >>> 8, address & 0xff),
      none,
    );
  },

  getSensorDefinition: (sensor: number) => {
    checkU8(sensor, 'sensor');
    return command('get', RDM_PID.sensorDefinition, Uint8Array.of(sensor), parseSensorDefinition);
  },
  getSensorValue: (sensor: number) => {
    checkU8(sensor, 'sensor');
    return command('get', RDM_PID.sensorValue, Uint8Array.of(sensor), parseSensorValue);
  },
  /** Reset a sensor's lowest/highest values (sensor 0xFF resets all). */
  resetSensorValue: (sensor: number) => {
    checkU8(sensor, 'sensor');
    return command('set', RDM_PID.sensorValue, Uint8Array.of(sensor), parseSensorValue);
  },

  getStatusMessages: (statusType: number = RDM_STATUS_TYPE.error) => {
    checkU8(statusType, 'status type');
    return command('get', RDM_PID.statusMessages, Uint8Array.of(statusType), parseStatusMessages);
  },
  /** QUEUED_MESSAGE: fetch the response held after an ACK_TIMER. */
  getQueuedMessage: (statusType: number = RDM_STATUS_TYPE.getLastMessage) =>
    command('get', RDM_PID.queuedMessage, Uint8Array.of(statusType), (d: Uint8Array) => d),

  getLampHours: () => command('get', RDM_PID.lampHours, EMPTY, parseU32('LAMP_HOURS')),
  getDeviceHours: () => command('get', RDM_PID.deviceHours, EMPTY, parseU32('DEVICE_HOURS')),

  getIdentifyDevice: () =>
    command('get', RDM_PID.identifyDevice, EMPTY, (d) => parseU8('IDENTIFY_DEVICE')(d) !== 0),
  setIdentifyDevice: (on: boolean) =>
    command('set', RDM_PID.identifyDevice, Uint8Array.of(on ? 1 : 0), none),

  /** Any PID: raw parameter data in, raw parameter data out. */
  raw: (commandClass: 'get' | 'set', pid: number, data: Uint8Array = EMPTY) => {
    checkU16(pid, 'PID');
    return command(commandClass, pid, data, (d: Uint8Array) => d);
  },
} as const;

/** Parameter data of a DISC_UNIQUE_BRANCH request. */
export function encodeUniqueBranchData(lower: RdmUid, upper: RdmUid): Uint8Array {
  const data = new Uint8Array(RDM_UID_LENGTH * 2);
  data.set(uidToBytes(lower), 0);
  data.set(uidToBytes(upper), RDM_UID_LENGTH);
  return data;
}

export function parseUniqueBranchData(data: Uint8Array): { lower: RdmUid; upper: RdmUid } {
  need(data, RDM_UID_LENGTH * 2, 'DISC_UNIQUE_BRANCH');
  return { lower: readUid(data, 0), upper: readUid(data, RDM_UID_LENGTH) };
}

export const rdmData = { u8, u16, s16, u32 } as const;
