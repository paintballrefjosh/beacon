import { EventEmitter } from 'node:events';
import type { RdmLink } from '../rdm/link.js';
import { listEnttecDevices } from './devices.js';
import type { EnttecDeviceInfo } from './devices.js';
import { EnttecUsbPro } from './usb-pro.js';
import type { EnttecDmxInfo, EnttecUsbProOptions } from './usb-pro.js';

export interface EnttecConnectionOptions {
  /**
   * Which widget: the USB serial number (survives unplug / replug on another port) or a device
   * path. With neither, the first widget found is used.
   */
  serialNumber?: string;
  path?: string;
  /** How often to look for the widget again while it is missing, ms. Default 1000. */
  pollMs?: number;
  driver?: EnttecUsbProOptions;
  /** Runs after every (re)connect before the connection counts as up: set parameters, receive mode... */
  setup?: (driver: EnttecUsbPro) => Promise<void>;
  /** Injection points for tests. */
  open?: (path: string, options?: EnttecUsbProOptions) => Promise<EnttecUsbPro>;
  list?: () => Promise<EnttecDeviceInfo[]>;
}

export type EnttecConnectionEvents = {
  connected: [driver: EnttecUsbPro, device: EnttecDeviceInfo | null];
  /** The widget went away (unplugged, port error) or `stop()` was called. */
  disconnected: [reason: string];
  /** Failures to find / open / set up the widget (reported once per distinct message). */
  error: [error: Error];
  dmx: [slots: Uint8Array, info: EnttecDmxInfo];
};

/**
 * Keeps an {@link EnttecUsbPro} alive across unplugging: when the port closes or errors it polls
 * the serial port list for the same serial number (or path) and reopens it, running `setup` again.
 * While the widget is missing `sendDmx` is a no-op and RDM calls resolve null.
 */
export class EnttecConnection extends EventEmitter<EnttecConnectionEvents> implements RdmLink {
  private readonly options: EnttecConnectionOptions;
  private readonly pollMs: number;
  private current: EnttecUsbPro | null = null;
  private currentDevice: EnttecDeviceInfo | null = null;
  private running = false;
  private connecting = false;
  private timer: NodeJS.Timeout | null = null;
  private lastError = '';

  constructor(options: EnttecConnectionOptions = {}) {
    super();
    this.options = options;
    this.pollMs = options.pollMs ?? 1000;
  }

  get driver(): EnttecUsbPro | null {
    return this.current;
  }

  get device(): EnttecDeviceInfo | null {
    return this.currentDevice;
  }

  get connected(): boolean {
    return this.current !== null;
  }

  /** Start connecting; resolves after the first attempt (successful or not). Never rejects. */
  async start(): Promise<void> {
    this.running = true;
    await this.attempt();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const driver = this.current;
    this.current = null;
    this.currentDevice = null;
    if (driver) {
      driver.removeAllListeners('close');
      await driver.close();
      this.emit('disconnected', 'stopped');
    }
  }

  sendDmx(universe512: Uint8Array): void {
    this.current?.sendDmx(universe512);
  }

  request(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array | null> {
    return this.current ? this.current.request(frame, timeoutMs) : Promise.resolve(null);
  }

  discoveryBranch(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array | null> {
    return this.current ? this.current.discoveryBranch(frame, timeoutMs) : Promise.resolve(null);
  }

  private async resolveTarget(): Promise<{ path: string; device: EnttecDeviceInfo | null } | null> {
    const { serialNumber, path } = this.options;
    if (path !== undefined && serialNumber === undefined) return { path, device: null };
    const devices = await (this.options.list ?? listEnttecDevices)();
    const match =
      serialNumber !== undefined
        ? devices.find((d) => d.serialNumber === serialNumber)
        : devices[0];
    return match ? { path: match.path, device: match } : null;
  }

  private async attempt(): Promise<void> {
    if (!this.running || this.connecting || this.current) return;
    this.connecting = true;
    let driver: EnttecUsbPro | null = null;
    try {
      const target = await this.resolveTarget();
      if (!target) throw new Error('Enttec widget not found');
      driver = await (this.options.open ?? EnttecUsbPro.open)(target.path, this.options.driver);
      await this.options.setup?.(driver);
      if (!this.running) {
        await driver.close();
        return;
      }
      const opened = driver;
      opened.on('dmx', (slots, info) => {
        this.emit('dmx', slots, info);
      });
      opened.on('error', (error) => {
        this.report(error);
      });
      opened.once('close', () => {
        if (this.current !== opened) return;
        this.current = null;
        this.currentDevice = null;
        this.emit('disconnected', 'port closed');
        this.scheduleRetry();
      });
      this.current = opened;
      this.currentDevice = target.device;
      this.lastError = '';
      this.emit('connected', opened, target.device);
    } catch (error) {
      if (driver) await driver.close().catch(() => undefined);
      this.report(error instanceof Error ? error : new Error(String(error)));
      this.scheduleRetry();
    } finally {
      this.connecting = false;
    }
  }

  private report(error: Error): void {
    if (error.message === this.lastError) return;
    this.lastError = error.message;
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }

  private scheduleRetry(): void {
    if (!this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.attempt();
    }, this.pollMs);
  }
}
