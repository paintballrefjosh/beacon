import { BeaconError, bindingSchema, surfaceEventSchema } from '@beacon/core';
import type {
  Actor,
  Binding,
  IgnoredConsole,
  PendingConsoles,
  BindingArgs,
  BindingDraft,
  CommandOutcome,
  LearnTarget,
  Permission,
  Surface,
  SurfaceEvent,
  SurfaceId,
  SurfacePorts,
  SurfaceStatus,
} from '@beacon/core';
import {
  BindingEngine,
  EMPTY_FEEDBACK_STATE,
  encodeMidi,
  FeedbackEngine,
  MidiClockEstimator,
  MidiParser,
  isMtcFullFrame,
  midiToInputEvent,
  mscToDispatches,
  oscToInputEvent,
  parseMsc,
  resolveCuelistArgs,
} from '@beacon/surfaces';
import type {
  MidiMessage,
  BindingDispatch,
  FeedbackOutput,
  FeedbackState,
  SurfaceInputEvent,
} from '@beacon/surfaces';
import { AUTH_CHANGED_TOPIC } from '../events/bus.js';
import type { BusEvent, EventBus } from '../events/bus.js';
import type { PlaybackService } from '../playback/playback-service.js';
import type { ProgramService } from '../playback/program-service.js';
import type { ProgrammerService } from '../playback/programmer-service.js';
import type { LiveState, NetworkServices } from '../services.js';
import type { SystemDb } from '../system/system-db.js';
import { matchPort } from './midi-driver.js';
import type { MidiDriver, MidiInputHandle, MidiOutputHandle } from './midi-driver.js';
import { OscEndpoint } from './osc-endpoint.js';
import type { NetworkMidiStatus } from './network-midi-driver.js';
import { pendingConsoles } from './pending-consoles.js';

/** The WebSocket topic of surface status, learn results and the activity monitor. */
export const SURFACES_TOPIC = 'surfaces';

/**
 * What a surface may do (documented in `docs/SPEC.md` §12.1): Operator-level playback only.
 * A surface actor holds the Operator role's effective permissions (admin overrides included)
 * narrowed to these keys: it can run playback commands, read, and toggle Show Lock, but never
 * edit the show, use the programmer or configure anything.
 */
export const SURFACE_PERMISSIONS: readonly Permission[] = [
  'show.view',
  'playback.run',
  'show.lock',
];

export interface SurfaceManagerOptions {
  system: SystemDb;
  bus: EventBus;
  program: ProgramService;
  playback: PlaybackService;
  programmer: ProgrammerService;
  live: LiveState;
  network: NetworkServices;
  /** The effective permissions of a role (auth service). */
  permissionsForRole: (role: 'operator') => Permission[];
  /** Run a command through the normal pipeline (permissions, Show Lock, audit, rate limit). */
  run: (actor: Actor, name: string, input: unknown) => Promise<CommandOutcome>;
  driver: MidiDriver;
  now: () => number;
  logger: {
    debug(obj: object, msg?: string): void;
    warn(obj: object, msg?: string): void;
    error(obj: object, msg?: string): void;
  };
  /** The interface OSC sockets bind to. Default: loopback unless the server is on the LAN. */
  oscBindHost?: () => string;
  /** Network MIDI (RTP-MIDI), whose state `ports()` reports. */
  networkMidi?: { status(): NetworkMidiStatus; checkPort(): Promise<void> };
  /** Monotonic milliseconds for MIDI clock timing. Default `performance.now`. */
  monotonicNow?: () => number;
  /**
   * Receives the `timeCode` / SysEx messages of surfaces with `mtcIn` (with the monotonic
   * arrival time) and is told when such a surface's input port (re)opens: the timecode service.
   */
  timecode?: {
    handleMidi(surface: Pick<Surface, 'id' | 'name'>, message: MidiMessage, monoMs: number): void;
    resetMidi(surfaceId: string): void;
  };
  /** Learn mode gives up after this long. Default 60 s. */
  learnTimeoutMs?: number;
  /** Minimum time between feedback flushes (≤ 50 Hz). Default 20 ms. */
  feedbackIntervalMs?: number;
  /** Full feedback refresh interval. Default 10 s. */
  feedbackRefreshMs?: number;
  /** Activity monitor events per surface are at most this often. Default 50 ms (20 Hz). */
  activityIntervalMs?: number;
  /** How often failed OSC binds are retried. Default 5 s. */
  retryMs?: number;
}

interface Runtime {
  surface: Surface;
  signature: string;
  bindings: Binding[];
  feedback: FeedbackEngine;
  parser: MidiParser;
  clock: MidiClockEstimator;
  actor: Actor;
  connected: boolean;
  error: string | undefined;
  lastInputAt: number | null;
  midiIn: MidiInputHandle | undefined;
  midiOut: MidiOutputHandle | undefined;
  osc: OscEndpoint | undefined;
  oscOpening: boolean;
  oscFailure: string | undefined;
  learn: { target: LearnTarget; actor: Actor; timer: NodeJS.Timeout } | undefined;
  activityAt: number;
  activityPending: SurfaceEvent | undefined;
  activityTimer: NodeJS.Timeout | undefined;
  /** Bumped when the runtime is replaced, so late async work (a bind) can tell. */
  closed: boolean;
}

const configSignature = (s: Surface): string => JSON.stringify([s.kind, s.enabled, s.midi, s.osc]);

const NUMERIC_SOURCES: ReadonlySet<string> = new Set(['cuelist.master', 'master.grand']);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The control surface runtime (SPEC §12): opens the enabled surfaces (MIDI ports through a
 * {@link MidiDriver}, OSC over UDP), feeds their input through the `BindingEngine`, runs the
 * resulting commands through the normal command pipeline as a `surface` actor, and keeps LEDs,
 * motor faders and OSC feedback in step with the playback state.
 *
 * Surfaces are reloaded from the system database whenever a `surface` / `binding` change event
 * is published (commands and undo alike). MIDI ports are matched by name and re-opened when a
 * device is plugged in again; nothing here ever throws into the server's start-up path.
 */
export class SurfaceManager {
  readonly #o: SurfaceManagerOptions;
  readonly #runtimes = new Map<string, Runtime>();
  readonly #engine: BindingEngine;
  readonly #pending = new Set<Promise<void>>();
  #unsubscribers: (() => void)[] = [];
  #stopWatch: (() => void) | undefined;
  #stopPendingWatch: (() => void) | undefined;
  #pendingSignature = '';
  #started = false;
  #permissions: Permission[] = [];
  #activityGate: () => boolean = () => true;
  // feedback scheduling
  #feedbackTimer: NodeJS.Timeout | undefined;
  #feedbackLastAt = 0;
  #housekeeping: NodeJS.Timeout | undefined;
  #beatTimer: NodeJS.Timeout | undefined;
  #lastRetryAt = 0;

  constructor(options: SurfaceManagerOptions) {
    this.#o = options;
    this.#engine = new BindingEngine({
      onDeferred: (dispatch) => this.#dispatch(dispatch),
      getCurrentValue: (binding) => this.#currentValue(binding),
      getToggleState: (binding) => this.#toggleState(binding),
    });
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#refreshPermissions();
    const { bus, program } = this.#o;
    this.#unsubscribers.push(
      bus.subscribe((event) => this.#onBusEvent(event)),
      program.onLoaded(() => {
        this.#engine.resetPickup();
        this.#markFeedback();
      }),
    );
    this.#housekeeping = setInterval(() => this.#housekeep(), 1000);
    this.#housekeeping.unref();
    // Plugged-in devices nobody has set up yet: told to the UI as they come and go.
    this.#stopPendingWatch = this.#o.driver.watchPorts(() => this.refreshPending());
    this.reload();
    this.#pendingSignature = JSON.stringify(this.pending());
  }

  /** Blank the surfaces, close every port and socket. */
  stop(): void {
    if (!this.#started) return;
    this.#started = false;
    for (const off of this.#unsubscribers) off();
    this.#unsubscribers = [];
    if (this.#housekeeping) clearInterval(this.#housekeeping);
    if (this.#feedbackTimer) clearTimeout(this.#feedbackTimer);
    if (this.#beatTimer) clearInterval(this.#beatTimer);
    this.#housekeeping = this.#feedbackTimer = undefined;
    this.#beatTimer = undefined;
    this.#stopWatch?.();
    this.#stopWatch = undefined;
    this.#stopPendingWatch?.();
    this.#stopPendingWatch = undefined;
    for (const runtime of [...this.#runtimes.values()]) this.#closeRuntime(runtime, true);
    this.#runtimes.clear();
    this.#engine.dispose();
    this.#o.driver.close();
  }

  /** Resolves when every asynchronous open (OSC binds) started so far has finished. */
  async settle(): Promise<void> {
    while (this.#pending.size > 0) await Promise.all([...this.#pending]);
  }

  /** Let `GET /surfaces` etc. know whether the activity monitor has listeners. */
  setActivityGate(gate: () => boolean): void {
    this.#activityGate = gate;
  }

  get driver(): MidiDriver {
    return this.#o.driver;
  }

  // ---- reading -----------------------------------------------------------------------------

  status(surfaceId: string): SurfaceStatus {
    const rt = this.#runtimes.get(surfaceId);
    if (!rt) return { connected: false, lastInputAt: null, learning: false };
    return {
      connected: rt.connected,
      lastInputAt: rt.lastInputAt === null ? null : new Date(rt.lastInputAt).toISOString(),
      ...(rt.error !== undefined ? { error: rt.error } : {}),
      learning: rt.learn !== undefined,
    };
  }

  /** Status of a surface that has no runtime (disabled): say why it is not connected. */
  statusOf(surface: Surface): SurfaceStatus {
    const status = this.status(surface.id);
    if (!this.#runtimes.has(surface.id) && !surface.enabled) {
      return { ...status, error: 'Disabled' };
    }
    return status;
  }

  /** {@link ports}, after checking whether another program holds the Network MIDI port. */
  async portsChecked(): Promise<SurfacePorts> {
    await this.#o.networkMidi?.checkPort();
    return this.ports();
  }

  ports(): SurfacePorts {
    const midi = this.#o.driver.listPorts();
    const addresses = this.#o.network
      .listInterfaces()
      .filter((i) => !i.internal)
      .map((i) => i.address);
    return {
      midi: {
        available: midi.available,
        ...(midi.error !== undefined ? { error: midi.error } : {}),
        inputs: midi.inputs,
        outputs: midi.outputs,
        driver: this.#o.driver.kind,
      },
      osc: {
        available: true,
        addresses,
        listening: [...this.#runtimes.values()]
          .filter((rt) => rt.surface.kind === 'osc' && rt.surface.osc)
          .map((rt) => ({
            surfaceId: rt.surface.id,
            port: rt.surface.osc?.listenPort ?? 0,
            ok: rt.osc !== undefined,
            ...(rt.oscFailure !== undefined ? { error: rt.oscFailure } : {}),
          })),
      },
      ...(this.#o.networkMidi ? { networkMidi: this.#o.networkMidi.status() } : {}),
    };
  }

  /** The MIDI devices that are plugged in but not set up, and the ones the user dismissed. */
  pending(): PendingConsoles {
    return pendingConsoles(
      this.#o.driver.listPorts(),
      this.#o.system.surfaces.list(),
      this.#o.system.settings.get('surfaces.ignoredPorts'),
    );
  }

  /** Recompute {@link pending} and tell the UI when it changed. */
  refreshPending(): void {
    if (!this.#started) return;
    try {
      const state = this.pending();
      const signature = JSON.stringify(state);
      if (signature === this.#pendingSignature) return;
      this.#pendingSignature = signature;
      this.#publish({ type: 'pending', ...state }, true);
    } catch (error) {
      this.#o.logger.error({ err: error }, 'failed to work out the pending consoles');
    }
  }

  /** Dismiss a device (`ignored`) or take the dismissal back. */
  setIgnored(entry: IgnoredConsole, ignored: boolean): PendingConsoles {
    const current = this.#o.system.settings.get('surfaces.ignoredPorts');
    const rest = current.filter((item) => item.id !== entry.id);
    this.#o.system.settings.set('surfaces.ignoredPorts', ignored ? [...rest, entry] : rest);
    this.refreshPending();
    return this.pending();
  }

  // ---- learn -------------------------------------------------------------------------------

  /**
   * Arm learn: the next control moved on the surface becomes a binding for `target`, created
   * with `binding.create` as `actor` (the user who armed it; their undo history gets the step).
   * Gives up after `learnTimeoutMs` so a forgotten session cannot swallow a later press.
   */
  arm(surfaceId: SurfaceId, target: LearnTarget, actor: Actor): void {
    const rt = this.#runtimes.get(surfaceId);
    if (!rt) throw BeaconError.conflict('The surface is disabled, so it cannot learn controls');
    this.#clearLearn(rt);
    this.#engine.arm(surfaceId, target);
    const timer = setTimeout(() => {
      if (this.#cancel(rt)) this.#publish({ type: 'learning', surfaceId, armed: false });
    }, this.#o.learnTimeoutMs ?? 60_000);
    timer.unref();
    rt.learn = { target, actor, timer };
    this.#publishStatus(rt);
    this.#publish({ type: 'learning', surfaceId, armed: true });
  }

  /** Disarm; returns whether it was armed. */
  cancelLearn(surfaceId: string): boolean {
    const rt = this.#runtimes.get(surfaceId);
    if (!rt) return false;
    const was = this.#cancel(rt);
    if (was) this.#publish({ type: 'learning', surfaceId: rt.surface.id, armed: false });
    return was;
  }

  #cancel(rt: Runtime): boolean {
    const was = rt.learn !== undefined;
    this.#clearLearn(rt);
    if (was) this.#publishStatus(rt);
    return was;
  }

  #clearLearn(rt: Runtime): void {
    if (rt.learn) clearTimeout(rt.learn.timer);
    rt.learn = undefined;
    this.#engine.cancelLearn(rt.surface.id);
  }

  // ---- reload ------------------------------------------------------------------------------

  #onBusEvent(event: BusEvent): void {
    if (event.topic === AUTH_CHANGED_TOPIC) {
      this.#refreshPermissions();
      return;
    }
    if (event.topic === 'playback') {
      this.#markFeedback();
      return;
    }
    if (event.topic === 'programmer') {
      const actor = event.actor;
      if (actor && this.#runtimes.has(actor.id)) this.#markFeedback();
      return;
    }
    if (event.topic !== 'show.changes') return;
    const entity = (event.data as { entity?: string }).entity;
    if (entity === 'surface' || entity === 'binding') this.reload();
  }

  #refreshPermissions(): void {
    const operator = new Set(this.#o.permissionsForRole('operator'));
    this.#permissions = SURFACE_PERMISSIONS.filter((p) => operator.has(p));
    for (const rt of this.#runtimes.values()) rt.actor = this.#actorFor(rt.surface);
  }

  #actorFor(surface: Surface): Actor {
    return {
      kind: 'surface',
      id: surface.id,
      displayName: surface.name,
      role: 'operator',
      permissions: this.#permissions,
      via: 'surface',
    };
  }

  /** Bring the running surfaces in line with the database. */
  reload(): void {
    if (!this.#started) return;
    try {
      const surfaces = this.#o.system.surfaces.list();
      const bindings = this.#o.system.surfaces.listBindings();
      this.#engine.setSurfaces(surfaces);
      this.#engine.setBindings(bindings);
      const live = new Set<string>(surfaces.map((s) => s.id));
      for (const [id, rt] of [...this.#runtimes]) {
        if (!live.has(id)) {
          this.#closeRuntime(rt, true);
          this.#runtimes.delete(id);
        }
      }
      for (const surface of surfaces) {
        const sig = configSignature(surface);
        let rt = this.#runtimes.get(surface.id);
        if (rt && (rt.signature !== sig || !surface.enabled)) {
          this.#closeRuntime(rt, true);
          this.#runtimes.delete(surface.id);
          rt = undefined;
        }
        if (!surface.enabled) continue;
        const mine = bindings.filter((b) => b.surfaceId === surface.id);
        if (!rt) {
          rt = this.#createRuntime(surface, sig, mine);
          this.#runtimes.set(surface.id, rt);
        } else {
          // Controls that lost their binding would keep their LED lit: blank with the old
          // bindings first, the next flush lights the new ones.
          if (JSON.stringify(rt.bindings) !== JSON.stringify(mine)) this.#blank(rt);
          rt.surface = surface;
          rt.actor = this.#actorFor(surface);
          rt.bindings = mine;
          rt.feedback.setBindings(mine);
          rt.feedback.setSurfaces([surface]);
        }
      }
      this.#updateWatch();
      for (const rt of this.#runtimes.values()) {
        if (rt.surface.kind === 'midi') this.#ensureMidi(rt);
      }
      this.#updateBeatTimer();
      this.#markFeedback();
      this.refreshPending();
    } catch (error) {
      this.#o.logger.error({ err: error }, 'failed to reload control surfaces');
    }
  }

  #createRuntime(surface: Surface, signature: string, bindings: Binding[]): Runtime {
    const feedback = new FeedbackEngine({ refreshIntervalMs: this.#o.feedbackRefreshMs ?? 10_000 });
    feedback.setBindings(bindings);
    feedback.setSurfaces([surface]);
    const rt: Runtime = {
      surface,
      signature,
      bindings,
      feedback,
      parser: new MidiParser(),
      clock: new MidiClockEstimator(),
      actor: this.#actorFor(surface),
      connected: false,
      error: undefined,
      lastInputAt: null,
      midiIn: undefined,
      midiOut: undefined,
      osc: undefined,
      oscOpening: false,
      oscFailure: undefined,
      learn: undefined,
      activityAt: 0,
      activityPending: undefined,
      activityTimer: undefined,
      closed: false,
    };
    if (surface.kind === 'osc') this.#openOsc(rt);
    return rt;
  }

  /** Close a runtime's ports; with `blank` first send "everything off" to LEDs. */
  #closeRuntime(rt: Runtime, blank: boolean): void {
    if (blank) this.#blank(rt);
    rt.closed = true;
    this.#clearLearn(rt);
    if (rt.activityTimer) clearTimeout(rt.activityTimer);
    this.#engine.cancelLearn(rt.surface.id);
    this.#closeMidi(rt);
    rt.osc?.close();
    rt.osc = undefined;
    if (rt.connected) {
      rt.connected = false;
      rt.error = undefined;
      this.#publishStatus(rt);
    }
  }

  #closeMidi(rt: Runtime): void {
    for (const handle of [rt.midiIn, rt.midiOut]) {
      try {
        handle?.close();
      } catch {
        // port already gone
      }
    }
    rt.midiIn = undefined;
    rt.midiOut = undefined;
  }

  // ---- MIDI connection ---------------------------------------------------------------------

  /** Start or stop watching for hot-plugs depending on whether any MIDI surface is enabled. */
  #updateWatch(): void {
    const wanted = [...this.#runtimes.values()].some((rt) => rt.surface.kind === 'midi');
    if (wanted && !this.#stopWatch) {
      this.#stopWatch = this.#o.driver.watchPorts(() => {
        for (const rt of this.#runtimes.values()) {
          if (rt.surface.kind === 'midi') this.#ensureMidi(rt);
        }
      });
    } else if (!wanted && this.#stopWatch) {
      this.#stopWatch();
      this.#stopWatch = undefined;
    }
  }

  /** Open the ports that exist and are not open, close those that vanished, update status. */
  #ensureMidi(rt: Runtime): void {
    const { midi } = rt.surface;
    if (!midi || rt.closed) return;
    const list = this.#o.driver.listPorts();
    const was = { connected: rt.connected, error: rt.error };
    let opened = false;
    if (!list.available) {
      this.#closeMidi(rt);
      rt.connected = false;
      rt.error = list.error ?? 'MIDI is unavailable on this machine';
    } else {
      if (rt.midiIn && matchPort(midi.inputName, list.inputs) < 0) {
        this.#closeMidi(rt); // the device was unplugged: drop both ends, reopen on return
      }
      if (rt.midiOut && midi.outputName && matchPort(midi.outputName, list.outputs) < 0) {
        try {
          rt.midiOut.close();
        } catch {
          // gone
        }
        rt.midiOut = undefined;
      }
      if (!rt.midiIn && matchPort(midi.inputName, list.inputs) >= 0) {
        try {
          rt.parser.reset();
          rt.clock.reset();
          this.#o.timecode?.resetMidi(rt.surface.id);
          rt.midiIn = this.#o.driver.openInput(midi.inputName, (bytes) =>
            this.#onMidiBytes(rt, bytes),
          );
          opened = true;
        } catch (error) {
          rt.error = errorText(error);
        }
      }
      if (!rt.midiOut && midi.outputName && matchPort(midi.outputName, list.outputs) >= 0) {
        try {
          rt.midiOut = this.#o.driver.openOutput(midi.outputName);
          opened = true;
        } catch (error) {
          this.#o.logger.warn({ err: error, port: midi.outputName }, 'cannot open MIDI output');
        }
      }
      rt.connected = rt.midiIn !== undefined;
      if (!rt.connected) rt.error = `MIDI input "${midi.inputName}" is not connected`;
      else if (midi.outputName && !rt.midiOut) {
        rt.error = `MIDI output "${midi.outputName}" is not connected (no LED feedback)`;
      } else rt.error = undefined;
    }
    if (opened) {
      rt.feedback.invalidate(rt.surface.id);
      this.#markFeedback();
    }
    if (was.connected !== rt.connected || was.error !== rt.error) this.#publishStatus(rt);
  }

  // ---- OSC connection ----------------------------------------------------------------------

  #oscBindHost(): string {
    return this.#o.oscBindHost?.() ?? '127.0.0.1';
  }

  #openOsc(rt: Runtime): void {
    const { osc } = rt.surface;
    if (!osc || rt.oscOpening || rt.osc) return;
    rt.oscOpening = true;
    const endpoint = new OscEndpoint({
      port: osc.listenPort,
      bindHost: this.#oscBindHost(),
      feedback:
        osc.feedbackHost !== undefined && osc.feedbackPort !== undefined
          ? { host: osc.feedbackHost, port: osc.feedbackPort }
          : undefined,
      onMessage: (message) => {
        if (rt.closed) return;
        this.#handleInput(rt, oscToInputEvent(rt.surface.id, message.address, message.args));
      },
      onError: (error) => {
        this.#o.logger.warn({ err: error, surface: rt.surface.name }, 'OSC socket error');
      },
    });
    const task = endpoint
      .open()
      .then(
        () => {
          rt.oscOpening = false;
          if (rt.closed) {
            endpoint.close();
            return;
          }
          rt.osc = endpoint;
          rt.oscFailure = undefined;
          rt.connected = true;
          rt.error = undefined;
          rt.feedback.invalidate(rt.surface.id);
          this.#publishStatus(rt);
          this.#markFeedback();
        },
        (error: unknown) => {
          rt.oscOpening = false;
          if (rt.closed) return;
          rt.oscFailure = errorText(error);
          rt.connected = false;
          rt.error = `Cannot listen on UDP port ${osc.listenPort}: ${rt.oscFailure}`;
          this.#publishStatus(rt);
        },
      )
      .finally(() => {
        this.#pending.delete(task);
      });
    this.#pending.add(task);
  }

  // ---- input -------------------------------------------------------------------------------

  #onMidiBytes(rt: Runtime, bytes: Uint8Array): void {
    if (rt.closed) return;
    try {
      for (const message of rt.parser.push(bytes)) {
        switch (message.type) {
          case 'clock':
          case 'start':
          case 'continue':
          case 'stop': {
            if (!rt.surface.clockIn) break;
            const mono = this.#o.monotonicNow?.() ?? performance.now();
            const change = rt.clock.handle(message, mono);
            if (change) this.#runCommand(rt.actor, 'tempo.set', { bpm: change.bpm });
            break;
          }
          case 'timeCode':
            if (rt.surface.mtcIn) {
              this.#o.timecode?.handleMidi(
                rt.surface,
                message,
                this.#o.monotonicNow?.() ?? performance.now(),
              );
            }
            break;
          case 'sysex': {
            if (rt.surface.mtcIn && isMtcFullFrame(message.data)) {
              this.#o.timecode?.handleMidi(
                rt.surface,
                message,
                this.#o.monotonicNow?.() ?? performance.now(),
              );
              break;
            }
            if (rt.surface.mscDeviceId === undefined) break;
            const msc = parseMsc(message.data);
            if (!msc) break;
            const dispatches = mscToDispatches(msc, { deviceId: rt.surface.mscDeviceId });
            if (dispatches.length === 0) break;
            rt.lastInputAt = this.#o.now();
            for (const d of dispatches) this.#runResolved(rt.actor, d.command, d.args);
            break;
          }
          default: {
            const event = midiToInputEvent(rt.surface.id, message);
            if (event) this.#handleInput(rt, event);
          }
        }
      }
    } catch (error) {
      this.#o.logger.error({ err: error, surface: rt.surface.name }, 'surface input failed');
    }
  }

  #handleInput(rt: Runtime, event: SurfaceInputEvent): void {
    rt.lastInputAt = this.#o.now();
    this.#publishActivity(rt, event);
    for (const out of this.#engine.handle(event)) {
      if (out.type === 'dispatch') this.#dispatch(out);
      else void this.#learned(rt, out.binding);
    }
  }

  /** Learn finished: store the binding as the user who armed it. */
  async #learned(rt: Runtime, draft: BindingDraft): Promise<void> {
    const armed = rt.learn;
    this.#clearLearn(rt);
    if (!armed) return;
    const outcome = await this.#o.run(armed.actor, 'binding.create', draft);
    if (outcome.ok) {
      const binding = bindingSchema.parse(outcome.output);
      this.#publish({ type: 'learned', surfaceId: rt.surface.id, binding }, true);
    } else {
      this.#o.logger.warn({ error: outcome.error.toJSON() }, 'learned binding was not saved');
      this.#publish({ type: 'learning', surfaceId: rt.surface.id, armed: false });
    }
    this.#publishStatus(rt);
  }

  #publishActivity(rt: Runtime, event: SurfaceInputEvent): void {
    if (!this.#activityGate()) return;
    const data: SurfaceEvent = {
      type: 'input',
      surfaceId: rt.surface.id,
      event: {
        kind: event.kind,
        ...(event.channel !== undefined ? { channel: event.channel } : {}),
        ...(event.number !== undefined ? { number: event.number } : {}),
        ...(event.address !== undefined ? { address: event.address } : {}),
        value: event.value,
        raw: event.raw,
      },
      at: new Date(this.#o.now()).toISOString(),
    };
    const interval = this.#o.activityIntervalMs ?? 50;
    const t = Date.now();
    if (!rt.activityTimer && t - rt.activityAt >= interval) {
      rt.activityAt = t;
      this.#publish(data, true);
      return;
    }
    rt.activityPending = data;
    rt.activityTimer ??= setTimeout(
      () => {
        rt.activityTimer = undefined;
        rt.activityAt = Date.now();
        const pending = rt.activityPending;
        rt.activityPending = undefined;
        if (pending && !rt.closed) this.#publish(pending, true);
      },
      Math.max(0, rt.activityAt + interval - t),
    );
    rt.activityTimer.unref();
  }

  // ---- dispatch ----------------------------------------------------------------------------

  #cuelistByNumber(n: number): { id: string; master: number } | undefined {
    const compiled = this.#o.program.current();
    const def = compiled?.program.cuelists.find((l) => l.number === n);
    if (!compiled || !def) return undefined;
    return { id: def.id, master: this.#o.playback.cuelistState(def, compiled).master };
  }

  #dispatch(d: BindingDispatch): void {
    const rt = this.#runtimes.get(d.surfaceId);
    if (!rt || rt.closed) return;
    this.#runResolved(rt.actor, d.command, d.args);
  }

  /** Resolve `cuelistNumber` against the open show, then run the command as the surface. */
  #runResolved(actor: Actor, command: string, args: Record<string, unknown>): void {
    const compiled = this.#o.program.ensureFresh();
    const resolution = resolveCuelistArgs(
      args as BindingArgs,
      (n) => compiled?.program.cuelists.find((l) => l.number === n)?.id,
    );
    if (!resolution.ok) {
      this.#o.logger.debug(
        { surface: actor.displayName, cuelistNumber: resolution.cuelistNumber },
        'surface binding dropped: the open show has no such cuelist',
      );
      return;
    }
    this.#runCommand(actor, command, resolution.args);
  }

  #runCommand(actor: Actor, command: string, input: unknown): void {
    this.#o.run(actor, command, input).then(
      (outcome) => {
        if (!outcome.ok) {
          this.#o.logger.debug(
            { surface: actor.displayName, command, error: outcome.error.code },
            'surface command failed',
          );
        }
      },
      (error: unknown) => {
        this.#o.logger.error({ err: error, command }, 'surface command crashed');
      },
    );
  }

  /** The current value of a fader binding's target, for soft takeover. */
  #currentValue(binding: Binding): number | undefined {
    switch (binding.command) {
      case 'cuelist.setMaster': {
        const n = binding.args['cuelistNumber'];
        return typeof n === 'number' ? this.#cuelistByNumber(n)?.master : undefined;
      }
      case 'master.grand.set':
        return this.#o.live.grandMaster;
      case 'tempo.set':
        return this.#o.playback.tempo().bpm;
      default:
        return undefined;
    }
  }

  /** The real on/off state of a toggle's target, when we can tell. */
  #toggleState(binding: Binding): boolean | undefined {
    if (binding.command === 'master.blackout.toggle') return this.#o.live.blackout;
    const n = binding.args['cuelistNumber'];
    if (
      (binding.command === 'cuelist.go' || binding.command === 'cuelist.jump') &&
      typeof n === 'number'
    ) {
      const compiled = this.#o.program.current();
      const def = compiled?.program.cuelists.find((l) => l.number === n);
      if (!compiled || !def) return undefined;
      return this.#o.playback.cuelistState(def, compiled).activeCueId !== null;
    }
    return undefined;
  }

  // ---- feedback ----------------------------------------------------------------------------

  #markFeedback(): void {
    if (!this.#started) return;
    if (this.#feedbackTimer) return;
    const interval = this.#o.feedbackIntervalMs ?? 20;
    const wait = Math.max(0, this.#feedbackLastAt + interval - Date.now());
    this.#feedbackTimer = setTimeout(() => {
      this.#feedbackTimer = undefined;
      this.flushFeedback();
    }, wait);
    this.#feedbackTimer.unref();
  }

  /** Send the changes (and, every 10 s, everything) to every connected surface now. */
  flushFeedback(): void {
    this.#feedbackLastAt = Date.now();
    if (this.#runtimes.size === 0) return;
    const base = this.#feedbackState();
    for (const rt of this.#runtimes.values()) {
      if (rt.closed || !rt.connected || !rt.bindings.some((b) => b.feedback)) continue;
      const state: FeedbackState = {
        ...base,
        blind: rt.bindings.some((b) => b.feedback?.source.kind === 'programmer.blind')
          ? this.#o.programmer.mode(rt.actor) === 'blind'
          : false,
      };
      this.#send(rt, rt.feedback.update(state, Date.now()));
    }
  }

  #feedbackState(): FeedbackState {
    const compiled = this.#o.program.current();
    const { playback, live } = this.#o;
    return {
      cuelists: compiled
        ? compiled.program.cuelists.map((def) => {
            const st = playback.cuelistState(def, compiled);
            const active = st.activeCueId !== null && !st.releasing;
            return {
              number: def.number,
              active,
              running: active && st.progress < 1,
              master: st.master,
            };
          })
        : [],
      grandMaster: live.grandMaster,
      blackout: live.blackout,
      beatPhase: playback.tempo().beatPhase,
      blind: false,
    };
  }

  #send(rt: Runtime, outputs: readonly FeedbackOutput[]): void {
    for (const output of outputs) {
      try {
        if (output.transport === 'midi') rt.midiOut?.send(output.bytes);
        else rt.osc?.send(output.address, output.args);
      } catch (error) {
        // The port vanished between polls: close the output and let hot-plug bring it back.
        this.#o.logger.debug({ err: error, surface: rt.surface.name }, 'feedback send failed');
        try {
          rt.midiOut?.close();
        } catch {
          // gone
        }
        rt.midiOut = undefined;
        rt.feedback.invalidate(rt.surface.id);
        this.#ensureMidi(rt);
        return;
      }
    }
  }

  /** LEDs off (levels such as motor faders are left alone). */
  #blank(rt: Runtime): void {
    if (!rt.connected) return;
    const numeric = new Set(
      rt.bindings
        .filter((b) => b.feedback && NUMERIC_SOURCES.has(b.feedback.source.kind))
        .map((b) => b.id),
    );
    const outputs = rt.feedback
      .refresh(EMPTY_FEEDBACK_STATE)
      .filter((o) => !numeric.has(o.bindingId))
      // "Idle" is often a dim color: a blanked surface is fully dark (velocity / value 0).
      .map((o): FeedbackOutput => {
        if (o.transport !== 'midi') return o;
        const m = o.message;
        if (m.type === 'noteOn') {
          return { ...o, bytes: encodeMidi({ ...m, velocity: 0 }) };
        }
        if (m.type === 'cc') return { ...o, bytes: encodeMidi({ ...m, value: 0 }) };
        return o;
      });
    this.#send(rt, outputs);
  }

  /** Flash the beat feedback: needs a faster tick than the engine's tempo events. */
  #updateBeatTimer(): void {
    const wanted = [...this.#runtimes.values()].some((rt) =>
      rt.bindings.some((b) => b.feedback?.source.kind === 'tempo.beat'),
    );
    if (wanted && !this.#beatTimer) {
      this.#beatTimer = setInterval(() => this.#markFeedback(), 50);
      this.#beatTimer.unref();
    } else if (!wanted && this.#beatTimer) {
      clearInterval(this.#beatTimer);
      this.#beatTimer = undefined;
    }
  }

  /** Once a second: make sure the periodic full refresh happens and failed opens are retried. */
  #housekeep(): void {
    this.#markFeedback();
    const t = Date.now();
    if (t - this.#lastRetryAt < (this.#o.retryMs ?? 5000)) return;
    this.#lastRetryAt = t;
    for (const rt of this.#runtimes.values()) {
      if (rt.surface.kind === 'osc' && !rt.osc) this.#openOsc(rt);
    }
  }

  // ---- events ------------------------------------------------------------------------------

  #publishStatus(rt: Runtime): void {
    const s = this.status(rt.surface.id);
    this.#publish({
      type: 'status',
      surfaceId: rt.surface.id,
      connected: s.connected,
      ...(s.error !== undefined ? { error: s.error } : {}),
      lastInputAt: s.lastInputAt,
      learning: s.learning,
    });
  }

  /** `restricted` events (activity, learn results) need `surfaces.configure`. */
  #publish(event: SurfaceEvent, restricted = false): void {
    this.#o.bus.publish({
      topic: SURFACES_TOPIC,
      data: surfaceEventSchema.parse(event),
      ...(restricted ? { requires: 'surfaces.configure' as const } : {}),
    });
  }
}
