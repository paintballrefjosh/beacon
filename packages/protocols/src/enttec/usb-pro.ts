import { EventEmitter } from 'node:events';
import type { RdmLink } from '../rdm/link.js';
import { RDM_START_CODE } from '../rdm/packet.js';
import { openEnttecSerialPort } from './devices.js';
import {
  ENTTEC_LABEL,
  ENTTEC_LABEL_MK2,
  ENTTEC_OVERHEAD,
  EnttecParser,
  applyChangeOfState,
  buildEnttecMessage,
  buildSetParametersData,
  dmxFrameMicroseconds,
  encodeSendDmx,
  parseReceivedDmx,
  parseSerialNumber,
  parseWidgetParameters,
} from './protocol.js';
import type { EnttecReceiveMode, EnttecSerialNumber, EnttecWidgetParameters } from './protocol.js';

/**
 * The part of a serial port the driver uses. `serialport`'s `SerialPort` fits; tests pass a fake.
 * `write` must call back once the bytes were handed to the OS, and the driver does not touch the
 * buffer again before that.
 */
export interface SerialPortLike {
  write(data: Uint8Array, callback?: (error?: Error | null) => void): unknown;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  close(callback?: (error?: Error | null) => void): unknown;
}

export interface EnttecUsbProOptions {
  /** Upper bound for DMX frames per second written to the widget. Default 40 (the widget's own limit). */
  maxRateHz?: number;
  /**
   * Default timeout of `request()` and `discoveryBranch()`, ms. Default 50: E1.20 responders answer
   * within 2.8 ms, the widget adds its own line turnaround and the FTDI USB latency timer (up to
   * 16 ms by default) delays the reply, so 30 ms is the practical minimum and 50 ms leaves margin.
   */
  rdmTimeoutMs?: number;
  /** Timeout of widget queries (parameters, serial number), ms. Default 500. */
  queryTimeoutMs?: number;
  /** DMX start codes delivered through `'dmx'`; other codes go to `'startCode'`. Default `[0]`. */
  startCodes?: readonly number[];
  /**
   * The widget adds the RDM start code (0xCC) itself: strip it from request frames before
   * sending labels 7 / 11. Default true (unverified against hardware: set false if your widget
   * expects the full frame).
   */
  rdmStripStartCode?: boolean;
  /** Monotonic clock in ms. Default `performance.now()`. */
  now?: () => number;
}

export interface EnttecDmxInfo {
  /** Slots in the received frame (the rest of the 512 are zero). */
  length: number;
  /** Status byte of the widget (see `ENTTEC_RX_STATUS`); 0 for change-of-state updates. */
  status: number;
  /** True when the frame was assembled from change-of-state packets. */
  changeOfState: boolean;
}

export type EnttecEvents = {
  /** A DMX input frame: always 512 slots (a copy you own). */
  dmx: [slots: Uint8Array, info: EnttecDmxInfo];
  /** A received packet with a start code that is not in `startCodes` and not an RDM reply. */
  startCode: [startCode: number, data: Uint8Array];
  error: [error: Error];
  /** The port closed (unplugged or `close()`d). Emitted once. */
  close: [];
};

export interface EnttecUsbProStats {
  framesSent: number;
  /** DMX frames replaced before they were written (latest wins). */
  framesCoalesced: number;
  rdmTransactions: number;
  rdmTimeouts: number;
  inputFrames: number;
  /** Receive overflow/overrun flags seen in the status byte. */
  inputOverflows: number;
}

interface Waiter {
  /** undefined = not for me (process normally), null = "no response", Uint8Array = the answer. */
  handle(label: number, data: Uint8Array): Uint8Array | null | undefined;
  settle(value: Uint8Array | null): void;
}

const DEFAULT_PARAMS: EnttecWidgetParameters = {
  firmware: { major: 0, minor: 0 },
  breakUnits: 9,
  mabUnits: 1,
  refreshRate: 0,
  userConfig: new Uint8Array(0),
};

const noop = (): void => {};

/**
 * Enttec DMX USB Pro driver (port 1 of a Pro / Pro Mk2, and protocol-compatible DMXking widgets).
 *
 * Output: `sendDmx` keeps at most one pending frame (the latest) and writes it when the previous
 * write completed and the minimum frame interval has passed, so a producer running faster than
 * the widget can never build up a queue. Input: widget packets are assembled into 512-slot frames
 * (`'dmx'`). RDM: implements {@link RdmLink} through labels 7 and 11.
 *
 * RDM behaviour: one transaction at a time (others queue). While a transaction is in flight DMX
 * output writes are held back (the widget interleaves RDM with its DMX refresh and must not be fed
 * label 6 while it waits for a responder); the pending frame is written right after. The reply
 * arrives as a Received DMX packet (label 5) whose start code is 0xCC; the driver hands the
 * `0xCC ...` frame to the caller. A transaction ends with the reply, with the widget's
 * "no response" indication (label 12, or an empty label 7 / 11 reply), or after the timeout.
 */
export class EnttecUsbPro extends EventEmitter<EnttecEvents> implements RdmLink {
  /** Open `path` at 57600 8N1 and wrap it. */
  static async open(path: string, options?: EnttecUsbProOptions): Promise<EnttecUsbPro> {
    return new EnttecUsbPro(await openEnttecSerialPort(path), options);
  }

  readonly stats: EnttecUsbProStats = {
    framesSent: 0,
    framesCoalesced: 0,
    rdmTransactions: 0,
    rdmTimeouts: 0,
    inputFrames: 0,
    inputOverflows: 0,
  };

  private readonly port: SerialPortLike;
  private readonly now: () => number;
  private readonly maxRateHz: number;
  private readonly rdmTimeoutMs: number;
  private readonly queryTimeoutMs: number;
  private readonly startCodes: ReadonlySet<number>;
  private readonly stripStartCode: boolean;
  private readonly parser: EnttecParser;

  private params: EnttecWidgetParameters | null = null;
  private mode: EnttecReceiveMode = 'always';
  private isClosed = false;

  // DMX output (all preallocated: the steady-state path does not allocate).
  private readonly pending = new Uint8Array(512);
  private pendingLength = 0;
  private hasPending = false;
  private readonly outBuf = Buffer.alloc(512 + 1 + ENTTEC_OVERHEAD);
  private outView: Buffer = this.outBuf.subarray(0, 0);
  private writing = false;
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  private timer: NodeJS.Timeout | null = null;
  private idleWaiters: (() => void)[] = [];
  private readonly onDmxWritten = (error?: Error | null): void => {
    this.writeDone(error);
  };

  // Transactions (queries and RDM).
  private chain: Promise<unknown> = Promise.resolve();
  private inFlight = false;
  private waiter: Waiter | null = null;

  // DMX input.
  private readonly inputFrame = new Uint8Array(512);
  private inputDirty = false;
  private inputInfo: EnttecDmxInfo = { length: 0, status: 0, changeOfState: false };

  constructor(port: SerialPortLike, options: EnttecUsbProOptions = {}) {
    super();
    this.port = port;
    this.now = options.now ?? (() => performance.now());
    this.maxRateHz = options.maxRateHz ?? 40;
    this.rdmTimeoutMs = options.rdmTimeoutMs ?? 50;
    this.queryTimeoutMs = options.queryTimeoutMs ?? 500;
    this.startCodes = new Set(options.startCodes ?? [0]);
    this.stripStartCode = options.rdmStripStartCode ?? true;
    this.parser = new EnttecParser((label, data) => {
      this.onMessage(label, data);
    });
    port.on('data', (chunk) => {
      this.parser.push(chunk);
      if (this.inputDirty) {
        this.inputDirty = false;
        this.emit('dmx', Uint8Array.from(this.inputFrame), { ...this.inputInfo });
      }
    });
    port.on('error', (error) => {
      if (this.listenerCount('error') > 0) this.emit('error', error);
    });
    port.on('close', () => {
      this.handleClose();
    });
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /** The widget parameters last read or written (null before `getParameters()` / `setParameters()`). */
  get parameters(): EnttecWidgetParameters | null {
    return this.params;
  }

  get receiveMode(): EnttecReceiveMode {
    return this.mode;
  }

  // ------------------------------------------------------------------ output

  /**
   * Queue a DMX frame (slots 1..N, N <= 512; padded to the widget's 24-slot minimum). The data is
   * copied. If an earlier frame is still waiting it is replaced: the widget always gets the latest.
   */
  sendDmx(universe512: Uint8Array): void {
    if (this.isClosed) return;
    const length = Math.min(512, universe512.length);
    if (this.hasPending) this.stats.framesCoalesced++;
    this.pending.set(length === universe512.length ? universe512 : universe512.subarray(0, length));
    this.pendingLength = length;
    this.hasPending = true;
    this.schedule();
  }

  /**
   * Smallest time between DMX frames for `slots` slots, ms: the longest of the configured rate cap,
   * the time the frame takes on the DMX line (break + MAB from the widget parameters, 44 us per slot)
   * and the widget's own refresh period when it has one.
   */
  minFrameIntervalMs(slots = 512): number {
    const p = this.params ?? DEFAULT_PARAMS;
    const line = dmxFrameMicroseconds(p.breakUnits, p.mabUnits, Math.max(24, slots)) / 1000;
    const rate = p.refreshRate > 0 ? 1000 / p.refreshRate : 0;
    return Math.max(1000 / this.maxRateHz, line, rate);
  }

  private schedule(): void {
    if (!this.hasPending || this.writing || this.inFlight || this.isClosed) return;
    const wait = this.lastWriteAt + this.minFrameIntervalMs(this.pendingLength) - this.now();
    if (wait <= 0) {
      this.flushDmx();
    } else if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.schedule();
      }, wait);
    }
  }

  private flushDmx(): void {
    const length = encodeSendDmx(this.outBuf, this.pending, this.pendingLength);
    if (this.outView.length !== length) this.outView = this.outBuf.subarray(0, length);
    this.hasPending = false;
    this.writing = true;
    this.lastWriteAt = this.now();
    this.stats.framesSent++;
    try {
      this.port.write(this.outView, this.onDmxWritten);
    } catch (error) {
      this.writeDone(toError(error));
    }
  }

  private writeDone(error?: Error | null): void {
    this.writing = false;
    if (error && this.listenerCount('error') > 0) this.emit('error', error);
    const waiters = this.idleWaiters;
    if (waiters.length > 0) {
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
    this.schedule();
  }

  private whenWriteIdle(): Promise<void> {
    if (!this.writing) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Write one non-DMX message; resolves when the OS accepted it. */
  private async writeMessage(label: number, data?: Uint8Array | ArrayLike<number>): Promise<void> {
    await this.whenWriteIdle();
    if (this.isClosed) throw new Error('Enttec port is closed');
    const message = buildEnttecMessage(label, data);
    this.writing = true;
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error | null): void => {
        this.writing = false;
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const w of waiters) w();
        if (error) reject(error);
        else resolve();
      };
      try {
        this.port.write(message, done);
      } catch (error) {
        done(toError(error));
      }
    });
  }

  /** Send a message with an arbitrary label (Mk2 / vendor extensions). Fire and forget. */
  async sendRaw(label: number, data?: Uint8Array | ArrayLike<number>): Promise<void> {
    await this.writeMessage(label, data);
  }

  // ------------------------------------------------------------------ widget queries

  /** Read the widget's firmware version, break/MAB times and refresh rate. */
  async getParameters(): Promise<EnttecWidgetParameters> {
    const reply = await this.query(
      ENTTEC_LABEL.getWidgetParameters,
      [0, 0],
      (label) => label === ENTTEC_LABEL.getWidgetParameters,
    );
    const parsed = parseWidgetParameters(reply);
    if (!parsed) throw new Error('Enttec: malformed widget parameters reply');
    this.params = parsed;
    return parsed;
  }

  /**
   * Change break time, mark-after-break and refresh rate (and keep the user config bytes). Values
   * are clamped to the widget's limits: break 9..127 units, MAB 1..127 units (10.67 us each), rate
   * 0..40 packets per second (0 = as fast as possible). Reads the current parameters first when
   * they are not known yet.
   */
  async setParameters(
    update: Partial<Pick<EnttecWidgetParameters, 'breakUnits' | 'mabUnits' | 'refreshRate'>>,
  ): Promise<EnttecWidgetParameters> {
    const current = this.params ?? (await this.getParameters());
    const next = {
      breakUnits: update.breakUnits ?? current.breakUnits,
      mabUnits: update.mabUnits ?? current.mabUnits,
      refreshRate: update.refreshRate ?? current.refreshRate,
      userConfig: current.userConfig,
    };
    const data = buildSetParametersData(next);
    await this.run(async () => {
      this.inFlight = true;
      try {
        await this.writeMessage(ENTTEC_LABEL.setWidgetParameters, data);
      } finally {
        this.inFlight = false;
        this.schedule();
      }
    });
    this.params = {
      ...current,
      breakUnits: data[2] as number,
      mabUnits: data[3] as number,
      refreshRate: data[4] as number,
    };
    return this.params;
  }

  async getSerialNumber(): Promise<EnttecSerialNumber> {
    const reply = await this.query(
      ENTTEC_LABEL.getSerialNumber,
      [],
      (label) => label === ENTTEC_LABEL.getSerialNumber,
    );
    const parsed = parseSerialNumber(reply);
    if (!parsed) throw new Error('Enttec: malformed serial number reply');
    return parsed;
  }

  /** Pro Mk2 API key (4 bytes). Unverified: label 13 as published for the Mk2; throws on timeout. */
  async getApiKey(): Promise<Uint8Array> {
    return await this.query(
      ENTTEC_LABEL_MK2.getApiKey,
      [],
      (label) => label === ENTTEC_LABEL_MK2.getApiKey,
    );
  }

  /** Choose between a full Received DMX packet per input frame and change-of-state packets. */
  async setReceiveMode(mode: EnttecReceiveMode): Promise<void> {
    await this.run(async () => {
      await this.writeMessage(ENTTEC_LABEL.receiveDmxOnChange, [mode === 'onChange' ? 1 : 0]);
    });
    this.mode = mode;
  }

  private async query(
    label: number,
    data: ArrayLike<number>,
    isReply: (label: number, data: Uint8Array) => boolean,
  ): Promise<Uint8Array> {
    const reply = await this.run(
      async () =>
        await this.transact(label, data, this.queryTimeoutMs, (l, d) =>
          isReply(l, d) ? Uint8Array.from(d) : undefined,
        ),
    );
    if (reply === null) throw new Error(`Enttec: no reply to label ${label} (timeout)`);
    return reply;
  }

  // ------------------------------------------------------------------ RDM (RdmLink)

  /**
   * Send an RDM request (frame starts with 0xCC) and resolve the reply frame (also starting with
   * 0xCC), or null when the widget reports no response or `timeoutMs` (default 50) passes. Replies
   * whose transaction number differs from the request's are ignored (late answers to a request
   * that already timed out).
   */
  async request(
    frame: Uint8Array,
    timeoutMs: number = this.rdmTimeoutMs,
  ): Promise<Uint8Array | null> {
    const payload = this.rdmPayload(frame);
    const tn = frame.length > 15 ? (frame[15] as number) : -1;
    return await this.run(async () => {
      this.stats.rdmTransactions++;
      const reply = await this.transact(ENTTEC_LABEL.sendRdm, payload, timeoutMs, (label, data) => {
        if (label === ENTTEC_LABEL.rdmTimeout) return null;
        if (label === ENTTEC_LABEL.sendRdm && data.length === 0) return null;
        if (label !== ENTTEC_LABEL.receivedDmx || data.length < 2) return undefined;
        if (data[1] !== RDM_START_CODE) return undefined;
        const out = Uint8Array.from(data.subarray(1));
        if (tn >= 0 && out.length > 15 && out[15] !== tn) return undefined; // stray reply
        return out;
      });
      if (reply === null) this.stats.rdmTimeouts++;
      return reply;
    });
  }

  /**
   * Send a DISC_UNIQUE_BRANCH frame (label 11) and resolve the raw response bytes (preamble
   * included, possibly collided), or null when the widget reports no response or `timeoutMs`
   * (default 50) passes. Unverified: the widget may deliver the bytes as a label 11 reply or as a
   * received packet whose start code is the first response byte (0xFE / 0xAA); both are accepted.
   */
  async discoveryBranch(
    frame: Uint8Array,
    timeoutMs: number = this.rdmTimeoutMs,
  ): Promise<Uint8Array | null> {
    const payload = this.rdmPayload(frame);
    return await this.run(async () => {
      this.stats.rdmTransactions++;
      const reply = await this.transact(
        ENTTEC_LABEL.sendRdmDiscovery,
        payload,
        timeoutMs,
        (label, data) => {
          if (label === ENTTEC_LABEL.rdmTimeout) return null;
          if (label === ENTTEC_LABEL.sendRdmDiscovery) {
            return data.length === 0 ? null : Uint8Array.from(data);
          }
          if (label === ENTTEC_LABEL.receivedDmx && data.length >= 2 && data[1] !== 0) {
            return Uint8Array.from(data.subarray(1));
          }
          return undefined;
        },
      );
      if (reply === null) this.stats.rdmTimeouts++;
      return reply;
    });
  }

  private rdmPayload(frame: Uint8Array): Uint8Array {
    if (frame.length < 2 || frame[0] !== RDM_START_CODE) {
      throw new RangeError('RDM frame must start with start code 0xCC');
    }
    return this.stripStartCode ? frame.subarray(1) : frame;
  }

  // ------------------------------------------------------------------ transactions

  /** Serialise tasks: one transaction at a time, a failure does not block the next. */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task, task);
    this.chain = result.then(noop, noop);
    return result;
  }

  /**
   * Write `label`/`data` and wait for the answer `handle` extracts (see {@link Waiter}); resolves
   * null on timeout. DMX output is held back until the transaction ends, except that a frame that
   * is already due is written first so queued transactions cannot starve the line.
   */
  private async transact(
    label: number,
    data: ArrayLike<number>,
    timeoutMs: number,
    handle: Waiter['handle'],
  ): Promise<Uint8Array | null> {
    if (this.isClosed) throw new Error('Enttec port is closed');
    if (this.hasPending && !this.writing) this.schedule();
    await this.whenWriteIdle();
    this.inFlight = true;
    let timer: NodeJS.Timeout | null = null;
    let settled = false;
    try {
      const answer = new Promise<Uint8Array | null>((resolve) => {
        const waiter: Waiter = {
          handle,
          settle: (value) => {
            settled = true;
            if (timer) clearTimeout(timer);
            if (this.waiter === waiter) this.waiter = null;
            resolve(value);
          },
        };
        this.waiter = waiter;
      });
      await this.writeMessage(label, data);
      // The reply may already have arrived while the write callback was pending.
      if (!settled) {
        timer = setTimeout(() => {
          this.waiter?.settle(null);
        }, timeoutMs);
      }
      return await answer;
    } finally {
      if (timer) clearTimeout(timer);
      this.waiter = null;
      this.inFlight = false;
      this.schedule();
    }
  }

  // ------------------------------------------------------------------ input

  private onMessage(label: number, data: Uint8Array): void {
    const waiter = this.waiter;
    if (waiter) {
      const answer = waiter.handle(label, data);
      if (answer !== undefined) {
        waiter.settle(answer);
        return;
      }
    }
    if (label === ENTTEC_LABEL.receivedDmx) {
      const packet = parseReceivedDmx(data);
      if (!packet) return;
      if (packet.status !== 0) this.stats.inputOverflows++;
      if (!this.startCodes.has(packet.startCode)) {
        this.emit('startCode', packet.startCode, Uint8Array.from(packet.slots));
        return;
      }
      const n = Math.min(512, packet.slots.length);
      this.inputFrame.set(packet.slots.subarray(0, n));
      this.inputFrame.fill(0, n);
      this.inputInfo = { length: n, status: packet.status, changeOfState: false };
      this.inputDirty = true;
      this.stats.inputFrames++;
    } else if (label === ENTTEC_LABEL.changeOfState) {
      if (applyChangeOfState(this.inputFrame, data) >= 0) {
        this.inputInfo = {
          length: 512,
          status: 0,
          changeOfState: true,
        };
        this.inputDirty = true;
        this.stats.inputFrames++;
      }
    }
  }

  // ------------------------------------------------------------------ lifecycle

  /** Close the port. Idempotent. */
  async close(): Promise<void> {
    if (this.isClosed) return;
    const closing = new Promise<void>((resolve) => {
      try {
        this.port.close(() => {
          resolve();
        });
      } catch {
        resolve();
      }
    });
    this.handleClose();
    await closing;
  }

  private handleClose(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.hasPending = false;
    this.waiter?.settle(null);
    this.waiter = null;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
    this.emit('close');
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
