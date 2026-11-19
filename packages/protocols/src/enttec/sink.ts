import type { RdmLink } from '../rdm/link.js';
import { EnttecConnection } from './connection.js';
import type { EnttecConnectionOptions } from './connection.js';
import type { EnttecReceiveMode } from './protocol.js';
import type { EnttecUsbPro } from './usb-pro.js';

/**
 * Engine output sink for an Enttec DMX USB Pro. It has the shape of the engine's `OutputSink`
 * (open / send / frameEnd / close, plus the optional `onCommand`) without importing the engine
 * package, so `@beacon/protocols` stays free of engine dependencies; the engine worker only needs
 * a module that returns it from `createSinks`.
 */
export interface EnttecSinkConfig extends Pick<
  EnttecConnectionOptions,
  'serialNumber' | 'path' | 'pollMs'
> {
  /** The Beacon universe (1-based) sent to the widget's port 1. */
  universe: number;
  /** DMX timing written to the widget after every (re)connect. */
  params?: { breakUnits?: number; mabUnits?: number; refreshRate?: number };
  /** Cap on frames per second written to the widget. Default 40. */
  maxRateHz?: number;
  /** Default RDM reply timeout, ms (see {@link EnttecUsbProOptions.rdmTimeoutMs}). */
  rdmTimeoutMs?: number;
  /** Reject `open()` when the widget cannot be opened. Default false: keep retrying in the background. */
  required?: boolean;
  /**
   * Also read DMX input from the widget and report it as `enttec-input` messages for
   * `EngineHost.setInput`. `universe` is the Beacon universe the input feeds.
   */
  input?: { universe: number; mode?: EnttecReceiveMode; maxRateHz?: number };
}

/** Posted when the widget connects or disconnects. */
export interface EnttecStatusMessage {
  kind: 'enttec-status';
  connected: boolean;
  path: string | null;
  serialNumber: string | null;
  error: string | null;
}

/** DMX received by the widget (512 slots). */
export interface EnttecInputMessage {
  kind: 'enttec-input';
  /** Beacon universe the data should be merged into. */
  universe: number;
  data: Uint8Array;
}

/** Reply to an {@link EnttecRdmCommand}: `frame` is null when nothing answered. */
export interface EnttecRdmReplyMessage {
  kind: 'enttec-rdm-reply';
  id: number;
  frame: Uint8Array | null;
}

/** Sent to the sink with `EngineHost.sendSinkCommand` to run an RDM transaction on this widget. */
export interface EnttecRdmCommand {
  kind: 'enttec-rdm';
  id: number;
  op: 'request' | 'discovery';
  frame: Uint8Array;
  timeoutMs?: number;
}

export type EnttecSinkMessage = EnttecStatusMessage | EnttecInputMessage | EnttecRdmReplyMessage;

export interface EnttecSinkDeps {
  /** Posts a message to the host (`SinkContext.emit`). */
  emit?: (payload: EnttecSinkMessage) => void;
  /** Test injection points, passed to the connection. */
  open?: EnttecConnectionOptions['open'];
  list?: EnttecConnectionOptions['list'];
}

export class EnttecSink {
  readonly connection: EnttecConnection;
  private readonly config: EnttecSinkConfig;
  private readonly emitMessage: (payload: EnttecSinkMessage) => void;
  private lastInputAt = Number.NEGATIVE_INFINITY;
  private inputTimer: NodeJS.Timeout | null = null;
  private latestInput: Uint8Array | null = null;

  constructor(config: EnttecSinkConfig, deps: EnttecSinkDeps = {}) {
    if (!Number.isInteger(config.universe) || config.universe < 1) {
      throw new RangeError('Enttec sink universe must be a positive integer');
    }
    this.config = config;
    this.emitMessage = deps.emit ?? (() => {});
    this.connection = new EnttecConnection({
      ...(config.serialNumber !== undefined ? { serialNumber: config.serialNumber } : {}),
      ...(config.path !== undefined ? { path: config.path } : {}),
      ...(config.pollMs !== undefined ? { pollMs: config.pollMs } : {}),
      driver: {
        ...(config.maxRateHz !== undefined ? { maxRateHz: config.maxRateHz } : {}),
        ...(config.rdmTimeoutMs !== undefined ? { rdmTimeoutMs: config.rdmTimeoutMs } : {}),
      },
      setup: (driver) => this.setup(driver),
      ...(deps.open ? { open: deps.open } : {}),
      ...(deps.list ? { list: deps.list } : {}),
    });
    this.connection.on('connected', (_driver, device) => {
      this.emitMessage({
        kind: 'enttec-status',
        connected: true,
        path: device?.path ?? config.path ?? null,
        serialNumber: device?.serialNumber ?? config.serialNumber ?? null,
        error: null,
      });
    });
    this.connection.on('disconnected', (reason) => {
      this.emitMessage({
        kind: 'enttec-status',
        connected: false,
        path: null,
        serialNumber: config.serialNumber ?? null,
        error: reason,
      });
    });
    this.connection.on('error', (error) => {
      this.emitMessage({
        kind: 'enttec-status',
        connected: false,
        path: null,
        serialNumber: config.serialNumber ?? null,
        error: error.message,
      });
    });
    if (config.input) {
      const interval = 1000 / (config.input.maxRateHz ?? 44);
      this.connection.on('dmx', (slots) => {
        this.queueInput(slots, interval);
      });
    }
  }

  private async setup(driver: EnttecUsbPro): Promise<void> {
    const params = this.config.params;
    if (params) await driver.setParameters(params);
    else await driver.getParameters();
    if (this.config.input) await driver.setReceiveMode(this.config.input.mode ?? 'always');
  }

  /** The widget as an RDM wire (resolves null while it is unplugged). */
  get rdm(): RdmLink {
    return this.connection;
  }

  async open(): Promise<void> {
    await this.connection.start();
    if (this.config.required && !this.connection.connected) {
      await this.connection.stop();
      throw new Error('Enttec DMX USB Pro could not be opened');
    }
  }

  send(universe: number, data: Uint8Array): void {
    if (universe === this.config.universe) this.connection.sendDmx(data);
  }

  /** Handle an {@link EnttecRdmCommand}; the answer goes out as an {@link EnttecRdmReplyMessage}. */
  onCommand(payload: unknown): void {
    const cmd = payload as Partial<EnttecRdmCommand> | null;
    if (!cmd || cmd.kind !== 'enttec-rdm' || typeof cmd.id !== 'number' || !cmd.frame) return;
    const id = cmd.id;
    const work =
      cmd.op === 'discovery'
        ? this.connection.discoveryBranch(cmd.frame, cmd.timeoutMs)
        : this.connection.request(cmd.frame, cmd.timeoutMs);
    work.then(
      (frame) => {
        this.emitMessage({ kind: 'enttec-rdm-reply', id, frame });
      },
      () => {
        this.emitMessage({ kind: 'enttec-rdm-reply', id, frame: null });
      },
    );
  }

  async close(): Promise<void> {
    if (this.inputTimer) clearTimeout(this.inputTimer);
    this.inputTimer = null;
    await this.connection.stop();
  }

  private queueInput(slots: Uint8Array, intervalMs: number): void {
    this.latestInput = slots;
    const wait = this.lastInputAt + intervalMs - performance.now();
    if (wait <= 0) this.flushInput();
    else this.inputTimer ??= setTimeout(() => this.flushInput(), wait);
  }

  private flushInput(): void {
    this.inputTimer = null;
    const data = this.latestInput;
    const input = this.config.input;
    if (!data || !input) return;
    this.latestInput = null;
    this.lastInputAt = performance.now();
    this.emitMessage({ kind: 'enttec-input', universe: input.universe, data });
  }
}

/** Build the engine sink for an Enttec widget. */
export function createEnttecSink(config: EnttecSinkConfig, deps: EnttecSinkDeps = {}): EnttecSink {
  return new EnttecSink(config, deps);
}

/** The part of `EngineHost` the main-thread RDM client needs. */
export interface SinkCommandChannel {
  sendSinkCommand(payload: unknown): void;
  on(event: 'sink', listener: (event: { payload: unknown }) => void): () => void;
}

/**
 * An {@link RdmLink} on the main thread for a widget owned by an engine sink: requests travel to
 * the worker as sink commands and the answers come back as `enttec-rdm-reply` sink messages.
 * `replyGraceMs` (default 500) is added to the RDM timeout as a guard against a stuck worker.
 */
export class EnttecSinkRdmLink implements RdmLink {
  private nextId = 1;
  private readonly waiting = new Map<number, (frame: Uint8Array | null) => void>();
  private readonly off: () => void;
  private readonly channel: SinkCommandChannel;
  private readonly replyGraceMs: number;
  private readonly defaultTimeoutMs: number;

  constructor(
    channel: SinkCommandChannel,
    options: { replyGraceMs?: number; timeoutMs?: number } = {},
  ) {
    this.channel = channel;
    this.replyGraceMs = options.replyGraceMs ?? 500;
    this.defaultTimeoutMs = options.timeoutMs ?? 50;
    this.off = channel.on('sink', ({ payload }) => {
      const message = payload as Partial<EnttecRdmReplyMessage> | null;
      if (message?.kind !== 'enttec-rdm-reply' || typeof message.id !== 'number') return;
      const resolve = this.waiting.get(message.id);
      if (resolve) {
        this.waiting.delete(message.id);
        resolve(message.frame ?? null);
      }
    });
  }

  request(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array | null> {
    return this.call('request', frame, timeoutMs);
  }

  discoveryBranch(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array | null> {
    return this.call('discovery', frame, timeoutMs);
  }

  dispose(): void {
    this.off();
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
  }

  private call(
    op: 'request' | 'discovery',
    frame: Uint8Array,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<Uint8Array | null> {
    return new Promise((resolve) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(null);
      }, timeoutMs + this.replyGraceMs);
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      const command: EnttecRdmCommand = { kind: 'enttec-rdm', id, op, frame, timeoutMs };
      this.channel.sendSinkCommand(command);
    });
  }
}
