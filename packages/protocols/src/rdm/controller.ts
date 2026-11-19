/**
 * RDM controller: one per DMX line. Serialises transactions (the bus is half duplex, so exactly
 * one request is in flight), retries timeouts, follows ACK_TIMER / ACK_OVERFLOW responses, runs
 * discovery and offers typed device operations on top of {@link RdmCommands}.
 */
import {
  RDM_DEFAULT_SOURCE_UID,
  runRdmDiscovery,
  type RdmDiscoveryOptions,
  type RdmDiscoveryProgress,
  type RdmDiscoveryResult,
} from './discovery.js';
import type { RdmLink } from './link.js';
import {
  RDM_COMMAND_CLASS,
  decodeRdmFrame,
  encodeRdmFrame,
  interpretResponse,
  isRdmResponse,
  type RdmFrame,
  type RdmReply,
} from './packet.js';
import {
  RDM_PID,
  RDM_STATUS_TYPE,
  RdmCommands,
  formatSoftwareVersionId,
  scaleSensorReading,
  type RdmCommand,
  type RdmDeviceInfo,
  type RdmPersonality,
  type RdmSensorDefinition,
  type RdmSensorValue,
  type RdmStatusMessage,
} from './pids.js';
import { isBroadcastUid, normalizeUid, parseUid, type RdmUid } from './uid.js';

export class RdmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RdmError';
  }
}

/** No (valid) response arrived after all retries. */
export class RdmTimeoutError extends RdmError {
  readonly uid: RdmUid;
  readonly pid: number;
  constructor(uid: RdmUid, pid: number) {
    super(`No response from ${uid} for PID 0x${pid.toString(16).padStart(4, '0')}`);
    this.name = 'RdmTimeoutError';
    this.uid = uid;
    this.pid = pid;
  }
}

/** The responder answered NACK_REASON. */
export class RdmNackError extends RdmError {
  readonly uid: RdmUid;
  readonly pid: number;
  readonly reason: number;
  readonly reasonText: string;
  constructor(uid: RdmUid, pid: number, reason: number, reasonText: string) {
    super(`${uid} rejected PID 0x${pid.toString(16).padStart(4, '0')}: ${reasonText}`);
    this.name = 'RdmNackError';
    this.uid = uid;
    this.pid = pid;
    this.reason = reason;
    this.reasonText = reasonText;
  }
}

/** The responder's answer was inconsistent (bad overflow sequence, unusable data, ...). */
export class RdmProtocolError extends RdmError {
  constructor(message: string) {
    super(message);
    this.name = 'RdmProtocolError';
  }
}

export interface RdmDevice {
  uid: RdmUid;
  manufacturerId: number;
  modelId: number;
  /** MANUFACTURER_LABEL, when the device supports it. */
  manufacturer?: string;
  /** DEVICE_MODEL_DESCRIPTION. */
  model?: string;
  /** DEVICE_LABEL. */
  label?: string;
  /** SOFTWARE_VERSION_LABEL. */
  softwareVersion?: string;
  /** DMX slots used by the current personality. */
  footprint: number;
  /** 1..512; 0 when the device has no DMX address. */
  startAddress: number;
  personality: {
    /** 1-based. */
    current: number;
    count: number;
    descriptions?: RdmPersonality[];
  };
  subDevices: number;
  sensorCount: number;
}

export interface RdmLabels {
  manufacturer?: string;
  model?: string;
  label?: string;
  softwareVersion?: string;
}

export interface RdmSensor {
  definition: RdmSensorDefinition;
  value?: RdmSensorValue;
  /** `value.present` scaled by the definition's prefix (milli-volts -> volts), when read. */
  scaledValue?: number;
}

export type RdmStatusKind = 'advisory' | 'warning' | 'error' | 'lastMessage';

/** Where the list of devices comes from when the line cannot run the search itself (Art-Net TOD). */
export interface RdmUidSource {
  discoverUids(options: {
    /** True: rediscover everything from scratch. */
    full: boolean;
    known: RdmUid[];
    signal?: AbortSignal;
    onProgress?: (progress: RdmDiscoveryProgress) => void;
  }): Promise<{ uids: RdmUid[]; aborted?: boolean }>;
}

export interface RdmControllerOptions {
  /** Source UID of requests (default `7ff0:00beac01`, in the prototyping manufacturer range). */
  sourceUid?: RdmUid;
  /** Per-frame timeout handed to the link (default: the link's own). */
  timeoutMs?: number;
  /** Extra attempts after a timeout or an unusable reply (default 2). */
  retries?: number;
  /** Upper bound of ACK_OVERFLOW continuation requests for one parameter (default 64). */
  maxOverflowParts?: number;
  /** Upper bound of QUEUED_MESSAGE polls after an ACK_TIMER (default 10). */
  maxTimerPolls?: number;
  /** Wait function (injectable for tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Replace the built-in binary search (Art-Net nodes keep the table of devices themselves). */
  uidSource?: RdmUidSource;
  /** Extra settings for the built-in discovery. */
  discovery?: Partial<Omit<RdmDiscoveryOptions, 'link' | 'known' | 'signal' | 'onProgress'>>;
  /** Read DMX_PERSONALITY_DESCRIPTION for every personality while describing a device (default true). */
  readPersonalityDescriptions?: boolean;
}

export interface RdmDiscoverOptions {
  /** Ignore the known devices and search the whole UID space again (default false). */
  full?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: RdmDiscoveryProgress) => void;
  /** Only find UIDs, do not read device details (default true: read them). */
  readDetails?: boolean;
}

export interface RdmDiscoveryReport {
  devices: RdmDevice[];
  /** UIDs seen for the first time. */
  added: RdmUid[];
  /** Previously known UIDs that did not answer any more (also removed from {@link RdmController.devices}). */
  lost: RdmUid[];
  /** Devices that answered discovery but could not be muted (they may disturb later discovery). */
  unmutable: RdmUid[];
  /** Devices whose details could not be read. */
  errors: { uid: RdmUid; message: string }[];
  aborted: boolean;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const COMMAND_CLASS_CODE = {
  get: RDM_COMMAND_CLASS.get,
  set: RDM_COMMAND_CLASS.set,
  discovery: RDM_COMMAND_CLASS.discovery,
} as const;

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

const STATUS_KIND_CODE: Record<RdmStatusKind, number> = {
  advisory: RDM_STATUS_TYPE.advisory,
  warning: RDM_STATUS_TYPE.warning,
  error: RDM_STATUS_TYPE.error,
  lastMessage: RDM_STATUS_TYPE.getLastMessage,
};

export class RdmController {
  readonly sourceUid: RdmUid;
  private readonly link: RdmLink;
  private readonly timeoutMs: number | undefined;
  private readonly retries: number;
  private readonly maxOverflowParts: number;
  private readonly maxTimerPolls: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly uidSource: RdmUidSource | undefined;
  private readonly discoveryOptions: RdmControllerOptions['discovery'];
  private readonly readPersonalityDescriptions: boolean;
  private readonly cache = new Map<RdmUid, RdmDevice>();
  private tail: Promise<unknown> = Promise.resolve();
  private tn = 0;

  constructor(link: RdmLink, options: RdmControllerOptions = {}) {
    this.link = link;
    this.sourceUid = normalizeUid(options.sourceUid ?? RDM_DEFAULT_SOURCE_UID);
    this.timeoutMs = options.timeoutMs;
    this.retries = options.retries ?? 2;
    this.maxOverflowParts = options.maxOverflowParts ?? 64;
    this.maxTimerPolls = options.maxTimerPolls ?? 10;
    this.sleep = options.sleep ?? defaultSleep;
    this.uidSource = options.uidSource;
    this.discoveryOptions = options.discovery;
    this.readPersonalityDescriptions = options.readPersonalityDescriptions ?? true;
  }

  // --- device list ---------------------------------------------------------------------------

  /** Devices found so far (sorted by UID). */
  devices(): RdmDevice[] {
    return [...this.cache.values()].sort((a, b) => a.uid.localeCompare(b.uid));
  }

  device(uid: RdmUid): RdmDevice | undefined {
    return this.cache.get(normalizeUid(uid));
  }

  /**
   * Find the devices on the line. Incremental by default: known devices are verified and only new
   * ones are searched for and described. `full: true` searches the whole UID space from scratch.
   */
  async discover(options: RdmDiscoverOptions = {}): Promise<RdmDiscoveryReport> {
    const full = options.full ?? false;
    const known = full ? [] : [...this.cache.keys()];
    const previous = new Set(this.cache.keys());

    const result = await this.enqueue(
      async (): Promise<Pick<RdmDiscoveryResult, 'uids' | 'aborted'> & { unmutable: RdmUid[] }> => {
        if (this.uidSource) {
          const r = await this.uidSource.discoverUids({
            full,
            known,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.onProgress ? { onProgress: options.onProgress } : {}),
          });
          return { uids: r.uids.map(normalizeUid), aborted: r.aborted ?? false, unmutable: [] };
        }
        const r = await runRdmDiscovery({
          timeoutMs: this.timeoutMs,
          ...this.discoveryOptions,
          link: this.link,
          source: this.sourceUid,
          nextTransactionNumber: () => this.nextTn(),
          ...(full ? {} : { known }),
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        });
        return { uids: r.uids, aborted: r.aborted, unmutable: r.unmutable };
      },
    );

    const found = new Set(result.uids);
    const lost: RdmUid[] = [];
    if (!result.aborted) {
      for (const uid of previous) {
        if (!found.has(uid)) {
          lost.push(uid);
          this.cache.delete(uid);
        }
      }
    }

    const added: RdmUid[] = [];
    const errors: RdmDiscoveryReport['errors'] = [];
    for (const uid of result.uids) {
      if (options.signal?.aborted) break;
      if (!previous.has(uid)) added.push(uid);
      if (options.readDetails === false) continue;
      if (previous.has(uid) && !full && this.cache.has(uid)) continue;
      try {
        await this.describeDevice(uid);
      } catch (error) {
        errors.push({ uid, message: error instanceof Error ? error.message : String(error) });
      }
    }

    return {
      devices: this.devices(),
      added,
      lost,
      unmutable: result.unmutable,
      errors,
      aborted: result.aborted || options.signal?.aborted === true,
    };
  }

  /** Read everything needed for the {@link RdmDevice} summary and store it. */
  describeDevice(uid: RdmUid): Promise<RdmDevice> {
    const id = normalizeUid(uid);
    return this.enqueue(async () => {
      const info = await this.run(id, RdmCommands.getDeviceInfo());
      const labels = await this.readLabels(id);
      const device = this.buildDevice(id, info, labels);
      if (this.readPersonalityDescriptions && info.personalityCount > 0) {
        const descriptions = await this.readPersonalities(id, info.personalityCount).catch(
          () => undefined,
        );
        if (descriptions && descriptions.length > 0) device.personality.descriptions = descriptions;
      }
      this.cache.set(id, device);
      return device;
    });
  }

  // --- typed operations ----------------------------------------------------------------------

  getDeviceInfo(uid: RdmUid): Promise<RdmDeviceInfo> {
    return this.send(uid, RdmCommands.getDeviceInfo());
  }

  getLabels(uid: RdmUid): Promise<RdmLabels> {
    const id = normalizeUid(uid);
    return this.enqueue(() => this.readLabels(id));
  }

  getSoftwareVersion(uid: RdmUid): Promise<string> {
    return this.send(uid, RdmCommands.getSoftwareVersionLabel());
  }

  getSupportedParameters(uid: RdmUid): Promise<number[]> {
    return this.send(uid, RdmCommands.getSupportedParameters());
  }

  async identify(uid: RdmUid, on: boolean): Promise<void> {
    await this.send(uid, RdmCommands.setIdentifyDevice(on));
  }

  getIdentify(uid: RdmUid): Promise<boolean> {
    return this.send(uid, RdmCommands.getIdentifyDevice());
  }

  /** Set the DMX start address and return the address read back from the device. */
  async setStartAddress(uid: RdmUid, address: number): Promise<number> {
    const id = normalizeUid(uid);
    await this.send(id, RdmCommands.setDmxStartAddress(address));
    const actual = await this.send(id, RdmCommands.getDmxStartAddress());
    const cached = this.cache.get(id);
    if (cached) cached.startAddress = actual;
    return actual;
  }

  /** Change the personality (mode); returns the refreshed device (footprint and address may change). */
  async setPersonality(uid: RdmUid, personality: number): Promise<RdmDevice> {
    const id = normalizeUid(uid);
    await this.send(id, RdmCommands.setDmxPersonality(personality));
    const info = await this.send(id, RdmCommands.getDeviceInfo());
    const cached = this.cache.get(id);
    if (!cached) return this.describeDevice(id);
    const updated: RdmDevice = {
      ...cached,
      footprint: info.footprint,
      startAddress: info.startAddress,
      personality: {
        ...cached.personality,
        current: info.personalityCurrent,
        count: info.personalityCount,
      },
      subDevices: info.subDeviceCount,
      sensorCount: info.sensorCount,
    };
    this.cache.set(id, updated);
    return updated;
  }

  /** Set DEVICE_LABEL and return the label read back. */
  async setLabel(uid: RdmUid, label: string): Promise<string> {
    const id = normalizeUid(uid);
    await this.send(id, RdmCommands.setDeviceLabel(label));
    const actual = await this.send(id, RdmCommands.getDeviceLabel());
    const cached = this.cache.get(id);
    if (cached) cached.label = actual;
    return actual;
  }

  getPersonalities(uid: RdmUid): Promise<RdmPersonality[]> {
    const id = normalizeUid(uid);
    return this.enqueue(async () => {
      const state = await this.run(id, RdmCommands.getDmxPersonality());
      return this.readPersonalities(id, state.count);
    });
  }

  /** Sensor definitions with their present values (a sensor that NACKs its value has none). */
  getSensors(uid: RdmUid): Promise<RdmSensor[]> {
    const id = normalizeUid(uid);
    return this.enqueue(async () => {
      const info = await this.run(id, RdmCommands.getDeviceInfo());
      const sensors: RdmSensor[] = [];
      for (let n = 0; n < info.sensorCount; n++) {
        const definition = await this.run(id, RdmCommands.getSensorDefinition(n));
        const sensor: RdmSensor = { definition };
        try {
          sensor.value = await this.run(id, RdmCommands.getSensorValue(n));
          sensor.scaledValue = scaleSensorReading(sensor.value.present, definition);
        } catch (error) {
          if (!(error instanceof RdmNackError)) throw error;
        }
        sensors.push(sensor);
      }
      return sensors;
    });
  }

  getStatusMessages(
    uid: RdmUid,
    kind: RdmStatusKind | number = 'error',
  ): Promise<RdmStatusMessage[]> {
    const type = typeof kind === 'number' ? kind : STATUS_KIND_CODE[kind];
    return this.send(uid, RdmCommands.getStatusMessages(type));
  }

  getLampHours(uid: RdmUid): Promise<number> {
    return this.send(uid, RdmCommands.getLampHours());
  }

  getDeviceHours(uid: RdmUid): Promise<number> {
    return this.send(uid, RdmCommands.getDeviceHours());
  }

  /** Run any typed command against one device (queued; returns the parsed ACK data). */
  send<T>(uid: RdmUid, command: RdmCommand<T>, subDevice = 0): Promise<T> {
    const id = normalizeUid(uid);
    return this.enqueue(() => this.run(id, command, subDevice));
  }

  /** Raw GET/SET: resolves the parameter data of the ACK (empty for SET). */
  raw(
    uid: RdmUid,
    commandClass: 'get' | 'set',
    pid: number,
    data: Uint8Array = new Uint8Array(0),
    subDevice = 0,
  ): Promise<Uint8Array> {
    return this.send(uid, RdmCommands.raw(commandClass, pid, data), subDevice);
  }

  // --- internals -----------------------------------------------------------------------------

  private nextTn(): number {
    const n = this.tn;
    this.tn = (this.tn + 1) & 0xff;
    return n;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private async run<T>(uid: RdmUid, command: RdmCommand<T>, subDevice = 0): Promise<T> {
    const data = await this.transact(
      uid,
      command.commandClass,
      command.pid,
      command.data,
      subDevice,
    );
    return command.parse(data);
  }

  private async optional<T>(uid: RdmUid, command: RdmCommand<T>): Promise<T | undefined> {
    try {
      return await this.run(uid, command);
    } catch (error) {
      if (error instanceof RdmNackError) return undefined;
      throw error;
    }
  }

  private async readLabels(uid: RdmUid): Promise<RdmLabels> {
    const labels: RdmLabels = {};
    const manufacturer = await this.optional(uid, RdmCommands.getManufacturerLabel());
    if (manufacturer) labels.manufacturer = manufacturer;
    const model = await this.optional(uid, RdmCommands.getDeviceModelDescription());
    if (model) labels.model = model;
    const label = await this.optional(uid, RdmCommands.getDeviceLabel());
    if (label) labels.label = label;
    const software = await this.optional(uid, RdmCommands.getSoftwareVersionLabel());
    if (software) labels.softwareVersion = software;
    return labels;
  }

  private async readPersonalities(uid: RdmUid, count: number): Promise<RdmPersonality[]> {
    const out: RdmPersonality[] = [];
    for (let i = 1; i <= count; i++) {
      out.push(await this.run(uid, RdmCommands.getDmxPersonalityDescription(i)));
    }
    return out;
  }

  private buildDevice(uid: RdmUid, info: RdmDeviceInfo, labels: RdmLabels): RdmDevice {
    const { manufacturerId } = parseUid(uid);
    const device: RdmDevice = {
      uid,
      manufacturerId,
      modelId: info.modelId,
      footprint: info.footprint,
      startAddress: info.startAddress,
      personality: { current: info.personalityCurrent, count: info.personalityCount },
      subDevices: info.subDeviceCount,
      sensorCount: info.sensorCount,
    };
    if (labels.manufacturer) device.manufacturer = labels.manufacturer;
    if (labels.model) device.model = labels.model;
    if (labels.label) device.label = labels.label;
    device.softwareVersion =
      labels.softwareVersion ?? formatSoftwareVersionId(info.softwareVersionId);
    return device;
  }

  /**
   * One complete transaction: send, retry on silence, follow ACK_OVERFLOW and ACK_TIMER, and
   * resolve the ACK's parameter data. Broadcast destinations get a single send and no response.
   */
  private async transact(
    uid: RdmUid,
    commandClass: 'get' | 'set' | 'discovery',
    pid: number,
    data: Uint8Array,
    subDevice: number,
  ): Promise<Uint8Array> {
    if (isBroadcastUid(uid)) {
      await this.link.request(
        encodeRdmFrame({
          destination: uid,
          source: this.sourceUid,
          transactionNumber: this.nextTn(),
          subDevice,
          commandClass: COMMAND_CLASS_CODE[commandClass],
          pid,
          data,
        }),
        this.timeoutMs,
      );
      return new Uint8Array(0);
    }

    const parts: Uint8Array[] = [];
    for (let part = 0; part <= this.maxOverflowParts; part++) {
      let reply = await this.exchange(uid, COMMAND_CLASS_CODE[commandClass], pid, data, subDevice);
      if (reply.kind === 'ackTimer') reply = await this.awaitQueued(uid, pid, commandClass, reply);
      switch (reply.kind) {
        case 'ack':
          return concat([...parts, reply.data]);
        case 'overflow':
          parts.push(reply.data);
          continue;
        case 'nack':
          throw new RdmNackError(uid, pid, reply.reason, reply.reasonText);
        case 'ackTimer':
          throw new RdmProtocolError(`${uid} kept answering ACK_TIMER`);
      }
    }
    throw new RdmProtocolError(`${uid} sent more than ${this.maxOverflowParts} overflow parts`);
  }

  /** After ACK_TIMER: wait, then poll QUEUED_MESSAGE until the held response for `pid` arrives. */
  private async awaitQueued(
    uid: RdmUid,
    pid: number,
    commandClass: 'get' | 'set' | 'discovery',
    timer: Extract<RdmReply, { kind: 'ackTimer' }>,
  ): Promise<RdmReply> {
    let delay = timer.delayMs;
    for (let poll = 0; poll < this.maxTimerPolls; poll++) {
      await this.sleep(delay);
      const { reply, frame } = await this.exchangeFrame(
        uid,
        RDM_COMMAND_CLASS.get,
        RDM_PID.queuedMessage,
        Uint8Array.of(RDM_STATUS_TYPE.getLastMessage),
        0,
        'any',
      );
      if (reply.kind === 'ackTimer') {
        delay = reply.delayMs;
        continue;
      }
      if (frame.pid === pid && frame.commandClass === COMMAND_CLASS_CODE[commandClass] + 1) {
        return reply;
      }
      if (reply.kind === 'nack' && frame.pid === RDM_PID.queuedMessage) return reply;
      // Some other queued message (e.g. a status report): ask again.
      delay = 100;
    }
    throw new RdmTimeoutError(uid, pid);
  }

  private async exchange(
    uid: RdmUid,
    commandClass: number,
    pid: number,
    data: Uint8Array,
    subDevice: number,
  ): Promise<RdmReply> {
    return (await this.exchangeFrame(uid, commandClass, pid, data, subDevice, pid)).reply;
  }

  /** Send one request (with retries) and return the validated, interpreted response. */
  private async exchangeFrame(
    uid: RdmUid,
    commandClass: number,
    pid: number,
    data: Uint8Array,
    subDevice: number,
    expectPid: number | 'any',
  ): Promise<{ reply: RdmReply; frame: RdmFrame }> {
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      const tn = this.nextTn();
      const raw = await this.link.request(
        encodeRdmFrame({
          destination: uid,
          source: this.sourceUid,
          transactionNumber: tn,
          subDevice,
          commandClass,
          pid,
          data,
        }),
        this.timeoutMs,
      );
      if (!raw) continue;
      const decoded = decodeRdmFrame(raw);
      if (!decoded.ok) continue;
      const frame = decoded.frame;
      if (
        !isRdmResponse(frame) ||
        frame.source !== uid ||
        frame.destination !== this.sourceUid ||
        frame.transactionNumber !== tn ||
        (expectPid !== 'any' && frame.pid !== expectPid)
      ) {
        continue; // stale or foreign frame: treat as no answer
      }
      try {
        return { reply: interpretResponse(frame), frame };
      } catch {
        continue;
      }
    }
    throw new RdmTimeoutError(uid, pid);
  }
}
