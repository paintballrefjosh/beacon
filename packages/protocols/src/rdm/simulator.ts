/**
 * A simulated RDM line: {@link RdmLink} backed by N virtual E1.20 responders. Used by the tests
 * and by the server's hardware-free dev mode. Everything is synchronous and deterministic (seeded
 * random numbers), no timers are involved.
 *
 * Discovery behaves like a real bus: devices whose UID is in the branch range and that are not
 * muted answer at the same time; two or more answers are combined byte-wise with OR, which is
 * what a collision looks like on the wire (the checksum then fails).
 */
import type { RdmLink } from './link.js';
import {
  RDM_COMMAND_CLASS,
  RDM_NACK_REASON,
  buildResponse,
  decodeRdmFrame,
  encodeDiscoveryResponse,
  encodeRdmFrame,
  type RdmFrame,
} from './packet.js';
import {
  RDM_PID,
  RDM_STATUS_TYPE,
  encodeDeviceInfo,
  encodeRdmText,
  parseUniqueBranchData,
  type RdmSensorDefinition,
} from './pids.js';
import {
  RDM_BROADCAST_UID,
  isBroadcastUid,
  normalizeUid,
  uidMatchesDestination,
  uidToNumber,
  type RdmUid,
} from './uid.js';

export interface SimulatedSensorConfig {
  description: string;
  /** Sensor type code, default 0 (temperature). */
  type?: number;
  /** Unit code, default 1 (degrees Celsius). */
  unit?: number;
  /** Prefix code, default 0. */
  prefix?: number;
  rangeMin?: number;
  rangeMax?: number;
  normalMin?: number;
  normalMax?: number;
  /** Present value (raw, before the prefix). Mutable at runtime through `device.sensors[n].value`. */
  value: number;
}

export interface SimulatedStatusMessage {
  subDevice?: number;
  /** {@link RDM_STATUS_TYPE}: advisory, warning or error. */
  statusType: number;
  messageId: number;
  value1?: number;
  value2?: number;
}

export interface SimulatedDeviceConfig {
  uid: RdmUid;
  modelId?: number;
  productCategory?: number;
  manufacturerLabel?: string;
  modelDescription?: string;
  label?: string;
  softwareVersionLabel?: string;
  softwareVersionId?: number;
  /** Default: a single 1-slot personality. */
  personalities?: { footprint: number; description: string }[];
  /** 1-based current personality (default 1). */
  personality?: number;
  /** 1..512 (default 1). */
  startAddress?: number;
  sensors?: SimulatedSensorConfig[];
  lampHours?: number;
  deviceHours?: number;
  statusMessages?: SimulatedStatusMessage[];
  /** PIDs the device answers with NACK unknown-PID even though it implements them. */
  unsupportedPids?: number[];
  /** PIDs answered with ACK_TIMER first; the real response is fetched through QUEUED_MESSAGE. */
  timerPids?: number[];
  /** Delay announced in the ACK_TIMER, ms (default 300). */
  timerDelayMs?: number;
  /** Split GET responses longer than this many bytes over several ACK_OVERFLOW responses. */
  overflowChunk?: number;
  /** Ignore this many DISC_MUTE requests before acknowledging (Infinity: never acknowledge). */
  muteFailures?: number;
  /** Start muted. */
  muted?: boolean;
}

interface SimSensor extends Required<Omit<SimulatedSensorConfig, 'value'>> {
  value: number;
  lowest: number;
  highest: number;
  recorded: number;
}

type SimResponse = { type: 'ack'; data?: Uint8Array } | { type: 'nack'; reason: number };

const u16 = (v: number): number[] => [(v >>> 8) & 0xff, v & 0xff];

/** One virtual responder. Mutable state is public so tests can inspect and change it. */
export class SimulatedRdmDevice {
  readonly uid: RdmUid;
  readonly modelId: number;
  readonly productCategory: number;
  manufacturerLabel: string;
  modelDescription: string;
  label: string;
  softwareVersionLabel: string;
  readonly softwareVersionId: number;
  readonly personalities: { footprint: number; description: string }[];
  personality: number;
  startAddress: number;
  readonly sensors: SimSensor[];
  lampHours: number;
  deviceHours: number;
  readonly statusMessages: SimulatedStatusMessage[];
  readonly unsupportedPids: Set<number>;
  readonly timerPids: Set<number>;
  readonly timerDelayMs: number;
  readonly overflowChunk: number | undefined;
  muteFailures: number;
  muted: boolean;
  identifying = false;
  /** DISC_MUTE requests received, for assertions. */
  muteRequests = 0;
  private readonly queue: { request: RdmFrame; response: SimResponse }[] = [];
  private readonly overflowOffsets = new Map<number, number>();

  constructor(config: SimulatedDeviceConfig) {
    this.uid = normalizeUid(config.uid);
    this.modelId = config.modelId ?? 1;
    this.productCategory = config.productCategory ?? 0x0100;
    this.manufacturerLabel = config.manufacturerLabel ?? 'Beacon Sim';
    this.modelDescription = config.modelDescription ?? 'Simulated fixture';
    this.label = config.label ?? '';
    this.softwareVersionLabel = config.softwareVersionLabel ?? '1.0.0';
    this.softwareVersionId = config.softwareVersionId ?? 0x01000000;
    this.personalities = config.personalities ?? [{ footprint: 1, description: '1 channel' }];
    this.personality = config.personality ?? 1;
    this.startAddress = config.startAddress ?? 1;
    this.sensors = (config.sensors ?? []).map((s) => ({
      description: s.description,
      type: s.type ?? 0,
      unit: s.unit ?? 1,
      prefix: s.prefix ?? 0,
      rangeMin: s.rangeMin ?? -100,
      rangeMax: s.rangeMax ?? 1000,
      normalMin: s.normalMin ?? 0,
      normalMax: s.normalMax ?? 100,
      value: s.value,
      lowest: s.value,
      highest: s.value,
      recorded: s.value,
    }));
    this.lampHours = config.lampHours ?? 0;
    this.deviceHours = config.deviceHours ?? 0;
    this.statusMessages = [...(config.statusMessages ?? [])];
    this.unsupportedPids = new Set(config.unsupportedPids ?? []);
    this.timerPids = new Set(config.timerPids ?? []);
    this.timerDelayMs = config.timerDelayMs ?? 300;
    this.overflowChunk = config.overflowChunk;
    this.muteFailures = config.muteFailures ?? 0;
    this.muted = config.muted ?? false;
  }

  get footprint(): number {
    return this.personalities[this.personality - 1]?.footprint ?? 0;
  }

  /** Does the device answer a DISC_UNIQUE_BRANCH for this range right now? */
  respondsToBranch(lower: number, upper: number): boolean {
    const n = uidToNumber(this.uid);
    return !this.muted && n >= lower && n <= upper;
  }

  /**
   * Process a request addressed to this device (unicast or broadcast) and return the response
   * frame, or null when none is sent.
   */
  handle(request: RdmFrame): Uint8Array | null {
    const broadcast = isBroadcastUid(request.destination);
    const response = this.process(request);
    if (broadcast || response === null) return null;
    if (
      response.type === 'nack' ||
      !this.timerPids.has(request.pid) ||
      request.pid === RDM_PID.queuedMessage
    ) {
      return this.frame(request, response);
    }
    // ACK_TIMER: park the real answer until the controller asks for it.
    this.queue.push({ request, response });
    return buildResponse(request, this.uid, { type: 'ackTimer', delayMs: this.timerDelayMs }, 0);
  }

  private frame(request: RdmFrame, response: SimResponse): Uint8Array {
    const messageCount = Math.min(this.queue.length, 255);
    if (response.type === 'nack') {
      return buildResponse(
        request,
        this.uid,
        { type: 'nack', reason: response.reason },
        messageCount,
      );
    }
    const data = response.data ?? new Uint8Array(0);
    const chunk = this.overflowChunk;
    if (
      chunk !== undefined &&
      request.commandClass === RDM_COMMAND_CLASS.get &&
      data.length > chunk
    ) {
      const offset = this.overflowOffsets.get(request.pid) ?? 0;
      const end = Math.min(data.length, offset + chunk);
      if (end < data.length) {
        this.overflowOffsets.set(request.pid, end);
        return buildResponse(
          request,
          this.uid,
          { type: 'overflow', data: data.subarray(offset, end) },
          messageCount,
        );
      }
      this.overflowOffsets.delete(request.pid);
      return buildResponse(
        request,
        this.uid,
        { type: 'ack', data: data.subarray(offset) },
        messageCount,
      );
    }
    return buildResponse(request, this.uid, { type: 'ack', data }, messageCount);
  }

  private process(request: RdmFrame): SimResponse | null {
    const { commandClass, pid } = request;
    if (commandClass === RDM_COMMAND_CLASS.discovery) return this.processDiscovery(request);
    if (commandClass !== RDM_COMMAND_CLASS.get && commandClass !== RDM_COMMAND_CLASS.set)
      return null;
    if (request.subDevice !== 0 && request.subDevice !== 0xffff) {
      return { type: 'nack', reason: RDM_NACK_REASON.subDeviceOutOfRange };
    }
    if (this.unsupportedPids.has(pid)) return { type: 'nack', reason: RDM_NACK_REASON.unknownPid };
    return commandClass === RDM_COMMAND_CLASS.get ? this.get(request) : this.set(request);
  }

  private processDiscovery(request: RdmFrame): SimResponse | null {
    const control = new Uint8Array(u16(0));
    switch (request.pid) {
      case RDM_PID.discMute:
        this.muteRequests++;
        if (this.muteFailures > 0) {
          this.muteFailures--;
          return null;
        }
        this.muted = true;
        return { type: 'ack', data: control };
      case RDM_PID.discUnMute:
        this.muted = false;
        return { type: 'ack', data: control };
      default:
        return null; // DISC_UNIQUE_BRANCH goes through discoveryBranch()
    }
  }

  private get(request: RdmFrame): SimResponse {
    const ack = (...bytes: number[]): SimResponse => ({
      type: 'ack',
      data: Uint8Array.from(bytes),
    });
    const text = (value: string): SimResponse => ({ type: 'ack', data: encodeRdmText(value) });
    const nack = (reason: number): SimResponse => ({ type: 'nack', reason });
    const arg = request.data;

    switch (request.pid) {
      case RDM_PID.deviceInfo:
        return {
          type: 'ack',
          data: encodeDeviceInfo({
            protocolVersion: 0x0100,
            modelId: this.modelId,
            productCategory: this.productCategory,
            softwareVersionId: this.softwareVersionId,
            footprint: this.footprint,
            personalityCurrent: this.personality,
            personalityCount: this.personalities.length,
            startAddress: this.footprint === 0 ? 0 : this.startAddress,
            subDeviceCount: 0,
            sensorCount: this.sensors.length,
          }),
        };
      case RDM_PID.supportedParameters: {
        const pids: number[] = [
          RDM_PID.manufacturerLabel,
          RDM_PID.deviceModelDescription,
          RDM_PID.deviceLabel,
          RDM_PID.statusMessages,
          RDM_PID.queuedMessage,
          RDM_PID.dmxPersonality,
          RDM_PID.dmxPersonalityDescription,
          RDM_PID.dmxStartAddress,
        ];
        if (this.sensors.length > 0) pids.push(RDM_PID.sensorDefinition, RDM_PID.sensorValue);
        pids.push(RDM_PID.lampHours, RDM_PID.deviceHours);
        return { type: 'ack', data: Uint8Array.from(pids.flatMap((p) => u16(p))) };
      }
      case RDM_PID.deviceModelDescription:
        return text(this.modelDescription);
      case RDM_PID.manufacturerLabel:
        return text(this.manufacturerLabel);
      case RDM_PID.deviceLabel:
        return text(this.label);
      case RDM_PID.softwareVersionLabel:
        return text(this.softwareVersionLabel);
      case RDM_PID.dmxPersonality:
        return ack(this.personality, this.personalities.length);
      case RDM_PID.dmxPersonalityDescription: {
        const index = arg[0] ?? 0;
        const p = this.personalities[index - 1];
        if (arg.length !== 1) return nack(RDM_NACK_REASON.formatError);
        if (!p) return nack(RDM_NACK_REASON.dataOutOfRange);
        return {
          type: 'ack',
          data: Uint8Array.from([index, ...u16(p.footprint), ...encodeRdmText(p.description)]),
        };
      }
      case RDM_PID.dmxStartAddress:
        if (this.footprint === 0) return nack(RDM_NACK_REASON.unknownPid);
        return ack(...u16(this.startAddress));
      case RDM_PID.sensorDefinition: {
        if (arg.length !== 1) return nack(RDM_NACK_REASON.formatError);
        const s = this.sensors[arg[0] ?? 0xff];
        if (!s) return nack(RDM_NACK_REASON.dataOutOfRange);
        const def: Omit<RdmSensorDefinition, 'description'> = {
          sensor: arg[0] ?? 0,
          type: s.type,
          unit: s.unit,
          prefix: s.prefix,
          rangeMin: s.rangeMin,
          rangeMax: s.rangeMax,
          normalMin: s.normalMin,
          normalMax: s.normalMax,
          recordedValueSupport: true,
          lowHighSupport: true,
        };
        return {
          type: 'ack',
          data: Uint8Array.from([
            def.sensor,
            def.type,
            def.unit,
            def.prefix,
            ...u16(def.rangeMin),
            ...u16(def.rangeMax),
            ...u16(def.normalMin),
            ...u16(def.normalMax),
            0x03,
            ...encodeRdmText(s.description),
          ]),
        };
      }
      case RDM_PID.sensorValue: {
        if (arg.length !== 1) return nack(RDM_NACK_REASON.formatError);
        const s = this.sensors[arg[0] ?? 0xff];
        if (!s) return nack(RDM_NACK_REASON.dataOutOfRange);
        return { type: 'ack', data: this.sensorValueData(arg[0] ?? 0, s) };
      }
      case RDM_PID.statusMessages: {
        if (arg.length !== 1) return nack(RDM_NACK_REASON.formatError);
        const type = arg[0] ?? 0;
        const matching =
          type === RDM_STATUS_TYPE.getLastMessage
            ? this.statusMessages.slice(-1)
            : this.statusMessages.filter((m) => m.statusType === type);
        const data = matching.flatMap((m) => [
          ...u16(m.subDevice ?? 0),
          m.statusType,
          ...u16(m.messageId),
          ...u16(m.value1 ?? 0),
          ...u16(m.value2 ?? 0),
        ]);
        return { type: 'ack', data: Uint8Array.from(data) };
      }
      case RDM_PID.queuedMessage: {
        // Parked responses are taken by the line (takeQueuedFrame); an empty queue answers
        // with an empty message, like a device with nothing to report.
        return { type: 'ack', data: new Uint8Array(0) };
      }
      case RDM_PID.lampHours:
        return ack(...this.u32(this.lampHours));
      case RDM_PID.deviceHours:
        return ack(...this.u32(this.deviceHours));
      case RDM_PID.identifyDevice:
        return ack(this.identifying ? 1 : 0);
      default:
        return nack(RDM_NACK_REASON.unknownPid);
    }
  }

  private u32(v: number): number[] {
    return [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  }

  private sensorValueData(index: number, s: SimSensor): Uint8Array {
    return Uint8Array.from([
      index,
      ...u16(s.value),
      ...u16(s.lowest),
      ...u16(s.highest),
      ...u16(s.recorded),
    ]);
  }

  private set(request: RdmFrame): SimResponse {
    const nack = (reason: number): SimResponse => ({ type: 'nack', reason });
    const ok: SimResponse = { type: 'ack' };
    const arg = request.data;

    switch (request.pid) {
      case RDM_PID.deviceLabel:
        this.label = String.fromCharCode(...arg).replace(/\0.*$/, '');
        return ok;
      case RDM_PID.dmxPersonality: {
        if (arg.length !== 1) return nack(RDM_NACK_REASON.formatError);
        const n = arg[0] ?? 0;
        if (n < 1 || n > this.personalities.length) return nack(RDM_NACK_REASON.dataOutOfRange);
        this.personality = n;
        return ok;
      }
      case RDM_PID.dmxStartAddress: {
        if (arg.length !== 2) return nack(RDM_NACK_REASON.formatError);
        const address = ((arg[0] ?? 0) << 8) | (arg[1] ?? 0);
        if (this.footprint === 0) return nack(RDM_NACK_REASON.unknownPid);
        if (address < 1 || address > 512) return nack(RDM_NACK_REASON.dataOutOfRange);
        this.startAddress = address;
        return ok;
      }
      case RDM_PID.identifyDevice:
        if (arg.length !== 1) return nack(RDM_NACK_REASON.formatError);
        if (arg[0] !== 0 && arg[0] !== 1) return nack(RDM_NACK_REASON.dataOutOfRange);
        this.identifying = arg[0] === 1;
        return ok;
      case RDM_PID.sensorValue: {
        if (arg.length !== 1) return nack(RDM_NACK_REASON.formatError);
        const n = arg[0] ?? 0;
        const targets = n === 0xff ? this.sensors : [this.sensors[n]];
        if (targets.length === 0 || targets.some((s) => !s))
          return nack(RDM_NACK_REASON.dataOutOfRange);
        for (const s of targets) {
          if (!s) continue;
          s.lowest = s.value;
          s.highest = s.value;
          s.recorded = s.value;
        }
        const first = n === 0xff ? this.sensors[0] : this.sensors[n];
        return first ? { type: 'ack', data: this.sensorValueData(n === 0xff ? 0 : n, first) } : ok;
      }
      case RDM_PID.deviceInfo:
      case RDM_PID.manufacturerLabel:
      case RDM_PID.deviceModelDescription:
      case RDM_PID.softwareVersionLabel:
      case RDM_PID.supportedParameters:
      case RDM_PID.dmxPersonalityDescription:
      case RDM_PID.sensorDefinition:
      case RDM_PID.statusMessages:
      case RDM_PID.lampHours:
      case RDM_PID.deviceHours:
        return nack(RDM_NACK_REASON.unsupportedCommandClass);
      default:
        return nack(RDM_NACK_REASON.unknownPid);
    }
  }

  /** Take the next parked (ACK_TIMER) response as a complete frame for the original request. */
  takeQueuedFrame(): Uint8Array | null {
    const queued = this.queue.shift();
    if (!queued) return null;
    return this.frame(queued.request, queued.response);
  }

  get queuedCount(): number {
    return this.queue.length;
  }
}

export interface SimulatedRdmLineOptions {
  /** Seed for the random preamble lengths and loss (default 1). */
  seed?: number;
  /** Probability 0..1 that a request/response pair or branch response is lost. Default 0. */
  lossRate?: number;
}

export interface SimulatedLineStats {
  requests: number;
  branches: number;
  collisions: number;
  dropped: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A DMX line with virtual RDM devices. Implements {@link RdmLink}. */
export class SimulatedRdmLine implements RdmLink {
  readonly devices: SimulatedRdmDevice[] = [];
  readonly stats: SimulatedLineStats = { requests: 0, branches: 0, collisions: 0, dropped: 0 };
  /** Every request frame seen (decoded), oldest first. */
  readonly log: RdmFrame[] = [];
  private readonly random: () => number;
  private readonly lossRate: number;
  private dropReplies = 0;
  private garbleBranches = 0;

  constructor(devices: SimulatedDeviceConfig[] = [], options: SimulatedRdmLineOptions = {}) {
    this.random = mulberry32(options.seed ?? 1);
    this.lossRate = options.lossRate ?? 0;
    for (const config of devices) this.addDevice(config);
  }

  addDevice(config: SimulatedDeviceConfig): SimulatedRdmDevice {
    const device = new SimulatedRdmDevice(config);
    if (this.devices.some((d) => d.uid === device.uid)) {
      throw new Error(`Duplicate simulated UID ${device.uid}`);
    }
    this.devices.push(device);
    return device;
  }

  removeDevice(uid: RdmUid): void {
    const id = normalizeUid(uid);
    const i = this.devices.findIndex((d) => d.uid === id);
    if (i >= 0) this.devices.splice(i, 1);
  }

  device(uid: RdmUid): SimulatedRdmDevice | undefined {
    const id = normalizeUid(uid);
    return this.devices.find((d) => d.uid === id);
  }

  /** Lose the next `n` replies / branch responses (simulates timeouts). */
  dropNext(n: number): void {
    this.dropReplies += n;
  }

  /** Turn the next `n` non-empty branch responses into line noise. */
  garbleNext(n: number): void {
    this.garbleBranches += n;
  }

  request(frame: Uint8Array, _timeoutMs?: number): Promise<Uint8Array | null> {
    return Promise.resolve(this.requestSync(frame));
  }

  discoveryBranch(frame: Uint8Array, _timeoutMs?: number): Promise<Uint8Array | null> {
    return Promise.resolve(this.branchSync(frame));
  }

  requestSync(frame: Uint8Array): Uint8Array | null {
    const decoded = decodeRdmFrame(frame);
    if (!decoded.ok) return null;
    const request = decoded.frame;
    this.stats.requests++;
    this.log.push(request);
    const reply = this.dispatch(request);
    if (reply && this.lose()) return null;
    return reply;
  }

  private dispatch(request: RdmFrame): Uint8Array | null {
    if (request.commandClass === RDM_COMMAND_CLASS.get && request.pid === RDM_PID.queuedMessage) {
      const target = this.devices.find((d) => d.uid === request.destination);
      const queued = target?.takeQueuedFrame();
      if (queued) {
        // The queued response answers the original request: re-address it to this poll.
        return this.readdress(queued, request);
      }
    }
    let reply: Uint8Array | null = null;
    for (const device of this.devices) {
      if (!uidMatchesDestination(device.uid, request.destination)) continue;
      const out = device.handle(request);
      if (out) reply = out;
    }
    return reply;
  }

  /** Make a parked response look like the reply to a later QUEUED_MESSAGE request. */
  private readdress(queued: Uint8Array, poll: RdmFrame): Uint8Array {
    const parsed = decodeRdmFrame(queued);
    if (!parsed.ok) return queued;
    const f = parsed.frame;
    return buildQueuedReply(poll, f);
  }

  private lose(): boolean {
    if (this.dropReplies > 0) {
      this.dropReplies--;
      this.stats.dropped++;
      return true;
    }
    if (this.lossRate > 0 && this.random() < this.lossRate) {
      this.stats.dropped++;
      return true;
    }
    return false;
  }

  branchSync(frame: Uint8Array): Uint8Array | null {
    const decoded = decodeRdmFrame(frame);
    if (!decoded.ok) return null;
    const request = decoded.frame;
    if (
      request.commandClass !== RDM_COMMAND_CLASS.discovery ||
      request.pid !== RDM_PID.discUniqueBranch ||
      request.destination !== RDM_BROADCAST_UID
    ) {
      return null;
    }
    this.stats.branches++;
    this.log.push(request);
    let range;
    try {
      range = parseUniqueBranchData(request.data);
    } catch {
      return null;
    }
    const lower = uidToNumber(range.lower);
    const upper = uidToNumber(range.upper);
    const responders = this.devices.filter((d) => d.respondsToBranch(lower, upper));
    if (responders.length === 0) return null;
    if (this.lose()) return null;

    const encoded = responders.map((d) =>
      encodeDiscoveryResponse(d.uid, Math.floor(this.random() * 8)),
    );
    if (this.garbleBranches > 0) {
      this.garbleBranches--;
      const noise = Uint8Array.from({ length: 12 }, () => Math.floor(this.random() * 256));
      noise[0] = 0x12; // never a valid preamble or delimiter
      return noise;
    }
    if (encoded.length === 1) return encoded[0] ?? null;
    this.stats.collisions++;
    const length = Math.max(...encoded.map((e) => e.length));
    const merged = new Uint8Array(length);
    for (const e of encoded)
      for (let i = 0; i < e.length; i++) merged[i] = (merged[i] ?? 0) | (e[i] ?? 0);
    return merged;
  }
}

/** The response to a QUEUED_MESSAGE poll: the parked frame's response type, PID and data. */
function buildQueuedReply(poll: RdmFrame, parked: RdmFrame): Uint8Array {
  return encodeRdmFrame({
    destination: poll.source,
    source: parked.source,
    transactionNumber: poll.transactionNumber,
    portIdOrResponseType: parked.portIdOrResponseType,
    messageCount: parked.messageCount,
    subDevice: parked.subDevice,
    commandClass: parked.commandClass,
    pid: parked.pid,
    data: parked.data,
  });
}
