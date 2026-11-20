import { BeaconError } from '@beacon/core';
import type { Fixture, FixtureProfile, RdmDeviceView, RdmEvent, RdmLine } from '@beacon/core';
import {
  ArtnetRdm,
  EnttecSinkRdmLink,
  RdmController,
  RdmError,
  RdmNackError,
  artnetRdmTargets,
  normalizeUid,
} from '@beacon/protocols';
import type {
  ArtNetNode,
  ArtnetRdmOptions,
  RdmControllerOptions,
  RdmDevice,
  RdmLink,
  SimulatedRdmLine,
  SinkCommandChannel,
} from '@beacon/protocols';
import type { RdmProfileMatch } from '@beacon/fixtures';
import type { FastifyBaseLogger } from 'fastify';
import { RigReader, findMode } from '../catalog/rig.js';
import type { Catalog } from '../catalog/catalog.js';
import type { EngineFacade } from '../engine/facade.js';
import { planOutputs } from '../engine/output-plan.js';
import type { EventBus } from '../events/bus.js';
import type { LibraryService } from '../library/library-service.js';
import type { NetworkServices } from '../services.js';
import type { SettingsStore } from '../system/settings-store.js';
import type { ArtnetHub } from './artnet-hub.js';
import { buildViews, descriptorOf, sensorViews, statusViews } from './rdm-view.js';
import type { DeviceExtras } from './rdm-view.js';
import { createSimulatedLine } from './sim-rdm.js';

export const RDM_TOPIC = 'rdm';
export const SIM_LINE_ID = 'sim:1';

export interface RdmServiceOptions {
  engine: EngineFacade;
  settings: SettingsStore;
  catalog: Catalog;
  library: LibraryService;
  network: NetworkServices;
  artnet: ArtnetHub;
  bus: EventBus;
  logger: FastifyBaseLogger;
  /** `BEACON_SIM_RDM`: a simulated line on universe 1 with this many devices (0 = none). */
  simulated?: number;
  /** Tests: controller tuning (retries, sleep, timeouts). */
  controller?: RdmControllerOptions;
  /** Tests: Art-Net RDM tuning (timeouts). */
  artnetRdm?: ArtnetRdmOptions;
  /** How long an Art-Net poll result is reused by `lines()` (default 30 s). */
  nodePollTtlMs?: number;
  /** How long ArtPoll listens (default 1000 ms). */
  nodePollTimeoutMs?: number;
  now?: () => number;
}

interface LineRuntime {
  id: string;
  kind: RdmLine['kind'];
  name: string;
  universe: number;
  /** Configuration the runtime was built for; a change rebuilds the line. */
  signature: string;
  controller: RdmController;
  status: RdmLine['status'];
  error: string | undefined;
  abort: AbortController | null;
  extras: Map<string, DeviceExtras>;
  /** Enttec output id, for the connection check. */
  outputId?: string;
  dispose(): void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Turn an RDM failure into an API error (409: the hardware did not do what was asked). */
function rdmFailure(error: unknown): BeaconError {
  if (BeaconError.is(error)) return error;
  if (error instanceof RdmNackError)
    return BeaconError.conflict(`Device refused: ${error.reasonText}`);
  if (error instanceof RdmError) return BeaconError.conflict(error.message);
  return BeaconError.conflict(`RDM failed: ${errorText(error)}`);
}

/**
 * RDM (SPEC §8.3): the DMX lines RDM can run on, discovery per line and the device operations.
 *
 * Lines: every enabled Enttec output (RDM over the widget the engine's sink owns), every Art-Net
 * node port ArtPoll finds, and, with `BEACON_SIM_RDM=<n>`, a simulated line on universe 1.
 * Each line has one {@link RdmController}, which queues transactions, so a device command waits
 * for a running discovery. A line runs one discovery at a time. Changing the output configuration
 * aborts discovery on the lines it affects.
 */
export class RdmService {
  readonly #o: RdmServiceOptions;
  readonly #lines = new Map<string, LineRuntime>();
  readonly #now: () => number;
  #sim: { line: SimulatedRdmLine } | null = null;
  #artnetRdm: ArtnetRdm | null = null;
  #artnetOpening: Promise<ArtnetRdm> | null = null;
  #nodes: ArtNetNode[] = [];
  #nodesAt = Number.NEGATIVE_INFINITY;
  #nodesPoll: Promise<void> | null = null;
  readonly #offBus: () => void;

  constructor(options: RdmServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    if ((options.simulated ?? 0) > 0)
      this.#sim = { line: createSimulatedLine(options.simulated as number) };
    // Output configuration changes abort the discovery of lines they affect.
    this.#offBus = options.bus.subscribe((event) => {
      if (event.topic !== 'show.changes') return;
      const data = event.data as { entity?: string; ids?: string[] } | null;
      if (data?.entity === 'settings' && data.ids?.includes('outputs')) this.#syncLines();
    });
  }

  /** The simulated line (tests poke its devices). */
  get simulatedLine(): SimulatedRdmLine | null {
    return this.#sim?.line ?? null;
  }

  async close(): Promise<void> {
    this.#offBus();
    for (const line of [...this.#lines.values()]) this.#drop(line);
    this.#lines.clear();
    const artnet = this.#artnetRdm;
    this.#artnetRdm = null;
    this.#artnetOpening = null;
    await artnet?.close().catch(() => undefined);
  }

  // ---- lines --------------------------------------------------------------------------------

  /** The lines, with Art-Net nodes from a (cached) ArtPoll. `refresh` polls again. */
  async lines(refresh = false): Promise<RdmLine[]> {
    await this.#pollNodes(refresh);
    return this.#syncLines().map((line) => this.#lineView(line));
  }

  #lineView(line: LineRuntime): RdmLine {
    const view: RdmLine = {
      id: line.id,
      kind: line.kind,
      name: line.name,
      universe: line.universe,
      status: line.status,
    };
    if (line.error !== undefined) view.error = line.error;
    if (line.kind === 'enttec' && line.status !== 'discovering') {
      const status = this.#o.engine.enttecStatus().find((e) => e.id === line.outputId);
      if (!status?.connected) {
        view.status = 'error';
        view.error = status?.error ?? 'The Enttec widget is not connected';
      }
    }
    return view;
  }

  async #pollNodes(force: boolean): Promise<void> {
    const ttl = this.#o.nodePollTtlMs ?? 30_000;
    const fresh = this.#now() - this.#nodesAt < ttl;
    if (!force && fresh) return;
    this.#nodesPoll ??= (async () => {
      try {
        const interfaces = this.#o.network.listInterfaces();
        const configured = this.#o.settings.outputs.universes
          .filter((u) => u.enabled)
          .flatMap((u) => u.outputs)
          .find((out) => out.protocol === 'artnet' && out.interface);
        const nic =
          configured && configured.protocol === 'artnet'
            ? interfaces.find(
                (i) => i.name === configured.interface || i.address === configured.interface,
              )?.address
            : undefined;
        this.#nodes = await this.#o.network.discoverArtNetNodes({
          timeoutMs: this.#o.nodePollTimeoutMs ?? 1000,
          ...(nic !== undefined ? { interfaceAddress: nic } : {}),
        });
      } catch (error) {
        // No network (or the poll socket is taken): Art-Net lines simply do not appear.
        this.#o.logger.debug({ err: error }, 'Art-Net node poll failed');
      } finally {
        this.#nodesAt = this.#now();
        this.#nodesPoll = null;
      }
    })();
    await this.#nodesPoll;
  }

  /** Make the line runtimes match the configuration; aborts and drops the ones that changed. */
  #syncLines(): LineRuntime[] {
    const wanted = new Map<string, { build: () => LineRuntime; signature: string }>();

    if (this.#sim) {
      const { line } = this.#sim;
      wanted.set(SIM_LINE_ID, {
        signature: 'sim',
        build: () =>
          this.#makeLine({
            id: SIM_LINE_ID,
            kind: 'simulated',
            name: 'Simulated RDM line',
            universe: 1,
            signature: 'sim',
            link: line,
          }),
      });
    }

    const plan = planOutputs(this.#o.settings.outputs);
    for (const enttec of plan.enttec) {
      const id = `enttec:${enttec.id}`;
      const signature = JSON.stringify(enttec);
      wanted.set(id, {
        signature,
        build: () => {
          const link = new EnttecSinkRdmLink(this.#sinkChannel(enttec.id));
          const line = this.#makeLine({
            id,
            kind: 'enttec',
            name: `Enttec USB DMX, universe ${enttec.universe}`,
            universe: enttec.universe,
            signature,
            link,
            outputId: enttec.id,
          });
          const inner = line.dispose.bind(line);
          line.dispose = () => {
            link.dispose();
            inner();
          };
          return line;
        },
      });
    }

    for (const { node, portAddress } of artnetRdmTargets(this.#nodes)) {
      const info = this.#nodes.find(
        (n) => n.sourceAddress === node && n.outputPortAddresses.includes(portAddress),
      );
      const id = `artnet:${node}:${portAddress}`;
      const signature = `artnet:${node}:${portAddress}`;
      wanted.set(id, {
        signature,
        build: () =>
          this.#makeLine({
            id,
            kind: 'artnet',
            name: `${info?.shortName || info?.longName || node} (port-address ${portAddress})`,
            universe: portAddress + 1,
            signature,
            controller: () => this.#artnetController(node, portAddress),
          }),
      });
    }

    for (const [id, line] of [...this.#lines]) {
      const next = wanted.get(id);
      if (!next || next.signature !== line.signature) {
        this.#drop(line);
        this.#lines.delete(id);
      }
    }
    for (const [id, next] of wanted) if (!this.#lines.has(id)) this.#lines.set(id, next.build());
    return [...this.#lines.values()];
  }

  #drop(line: LineRuntime): void {
    line.abort?.abort();
    line.dispose();
  }

  #makeLine(init: {
    id: string;
    kind: RdmLine['kind'];
    name: string;
    universe: number;
    signature: string;
    outputId?: string;
    link?: RdmLink;
    controller?: () => RdmController;
  }): LineRuntime {
    const controller =
      init.controller?.() ?? new RdmController(init.link as RdmLink, { ...this.#o.controller });
    const line: LineRuntime = {
      id: init.id,
      kind: init.kind,
      name: init.name,
      universe: init.universe,
      signature: init.signature,
      controller,
      status: 'idle',
      error: undefined,
      abort: null,
      extras: new Map(),
      dispose: () => undefined,
    };
    if (init.outputId !== undefined) line.outputId = init.outputId;
    return line;
  }

  /** The engine's sink command channel for one Enttec output (commands carry `outputId`). */
  #sinkChannel(outputId: string): SinkCommandChannel {
    const { engine } = this.#o;
    return {
      sendSinkCommand: (payload) => {
        engine.sendSinkCommand({ ...(payload as object), outputId });
      },
      on: (_event, listener) =>
        engine.onSinkMessage((payload) => {
          if ((payload as { outputId?: unknown } | null)?.outputId === outputId) {
            listener({ payload });
          }
        }),
    };
  }

  /**
   * The Art-Net RDM controller of a node port. The ArtnetRdm instance (one socket for all nodes)
   * is created on first use; its socket is the shared Art-Net hub. Binding is deferred to the
   * first operation, so listing lines never opens a socket.
   */
  #artnetController(node: string, portAddress: number): RdmController {
    const rdm = (this.#artnetRdm ??= new ArtnetRdm({
      ...this.#o.artnetRdm,
      createSocket: () => this.#o.artnet.rdmSocket(),
    }));
    return rdm.controller(node, portAddress, { ...this.#o.controller });
  }

  async #ensureArtnet(): Promise<void> {
    if (!this.#artnetRdm) return;
    const rdm = this.#artnetRdm;
    this.#artnetOpening ??= rdm.open().then(
      () => rdm,
      (error: unknown) => {
        this.#artnetOpening = null;
        throw error;
      },
    );
    await this.#artnetOpening;
  }

  #line(lineId: string): LineRuntime {
    const line = this.#syncLines().find((l) => l.id === lineId);
    if (!line) throw BeaconError.notFound('RDM line not found', { lineId });
    return line;
  }

  /** Throws when the line's hardware is not there (Enttec widget unplugged). */
  #assertReady(line: LineRuntime): void {
    if (line.kind !== 'enttec') return;
    const status = this.#o.engine.enttecStatus().find((s) => s.id === line.outputId);
    if (!status?.connected) {
      throw BeaconError.conflict(
        `The Enttec widget is not connected${status?.error ? `: ${status.error}` : ''}`,
      );
    }
  }

  // ---- events -------------------------------------------------------------------------------

  #publish(event: RdmEvent): void {
    this.#o.bus.publish({ topic: RDM_TOPIC, data: event, requires: 'rdm.view' });
  }

  // ---- views --------------------------------------------------------------------------------

  #rig(): { reader: RigReader } | null {
    const showId = this.#o.settings.currentShowId;
    if (!showId) return null;
    try {
      const show = this.#o.catalog.shows.require(showId);
      return { reader: new RigReader(this.#o.catalog.venues.handle(show.venueId)) };
    } catch {
      return null;
    }
  }

  /** The matches of `devices` against the venue and the library. */
  async matches(devices: readonly RdmDevice[]): Promise<(RdmProfileMatch | null)[]> {
    const profiles = this.#rig()?.reader.profiles() ?? [];
    try {
      return await this.#o.library.matchRdm(devices.map(descriptorOf), profiles);
    } catch (error) {
      this.#o.logger.warn({ err: error }, 'RDM auto-match failed');
      return devices.map(() => null);
    }
  }

  async #views(line: LineRuntime, devices: readonly RdmDevice[]): Promise<RdmDeviceView[]> {
    const rig = this.#rig();
    const profiles: FixtureProfile[] = rig?.reader.profiles() ?? [];
    const byProfile = new Map(profiles.map((p) => [p.id, p]));
    const fixtures: Fixture[] = rig?.reader.fixtures(line.universe) ?? [];
    const matches = await this.matches(devices);
    return buildViews(devices, matches, line.extras, {
      universe: line.universe,
      fixtures,
      venueProfiles: profiles,
      footprintOf: (fixture) => {
        const profile = byProfile.get(fixture.profileId);
        return profile ? findMode(profile, fixture.modeId)?.footprint : undefined;
      },
    });
  }

  /** The devices found so far on a line, as API views. */
  async devices(lineId: string): Promise<RdmDeviceView[]> {
    const line = this.#line(lineId);
    return this.#views(line, line.controller.devices());
  }

  /** The raw devices and matches of a line (for patching). */
  async rawDevices(
    lineId: string,
  ): Promise<{ line: RdmLine; devices: RdmDevice[]; matches: (RdmProfileMatch | null)[] }> {
    const line = this.#line(lineId);
    const devices = line.controller.devices();
    return { line: this.#lineView(line), devices, matches: await this.matches(devices) };
  }

  async #view(line: LineRuntime, device: RdmDevice): Promise<RdmDeviceView> {
    return (await this.#views(line, [device]))[0] as RdmDeviceView;
  }

  // ---- discovery ----------------------------------------------------------------------------

  async discover(
    lineId: string,
    full = false,
  ): Promise<{ devices: RdmDeviceView[]; added: string[]; lost: string[] }> {
    const line = this.#line(lineId);
    if (line.status === 'discovering') {
      throw BeaconError.conflict('A discovery is already running on this line', { lineId });
    }
    this.#assertReady(line);
    const abort = new AbortController();
    line.abort = abort;
    line.status = 'discovering';
    line.error = undefined;
    try {
      if (line.kind === 'artnet') await this.#ensureArtnet();
      const report = await line.controller.discover({
        full,
        signal: abort.signal,
        onProgress: (progress) => {
          this.#publish({ type: 'progress', lineId, found: progress.found, done: false });
        },
      });
      this.#publish({ type: 'progress', lineId, found: report.devices.length, done: true });
      if (abort.signal.aborted || report.aborted) {
        throw BeaconError.conflict(
          'Discovery was cancelled because the output configuration changed',
        );
      }
      const views = await this.#views(line, report.devices);
      for (const uid of report.lost) {
        line.extras.delete(uid);
        this.#publish({ type: 'lost', lineId, uid });
      }
      for (const view of views) {
        if (report.added.includes(view.uid))
          this.#publish({ type: 'device', lineId, device: view });
      }
      line.status = 'idle';
      return { devices: views, added: report.added, lost: report.lost };
    } catch (error) {
      const failure = rdmFailure(error);
      if (this.#lines.get(lineId) === line) {
        line.status = 'error';
        line.error = failure.message;
      }
      throw failure;
    } finally {
      if (line.abort === abort) line.abort = null;
      if (line.status === 'discovering') line.status = 'idle';
    }
  }

  // ---- device operations --------------------------------------------------------------------

  #device(line: LineRuntime, uid: string): RdmDevice {
    const device = line.controller.device(normalizeUid(uid));
    if (!device) {
      throw BeaconError.notFound(`No device ${uid} on this line: run a discovery first`, {
        lineId: line.id,
        uid,
      });
    }
    return device;
  }

  /** Run a device operation: ready check, error mapping, then publish the refreshed device. */
  async #op<T>(lineId: string, uid: string, run: (line: LineRuntime) => Promise<T>): Promise<T> {
    const line = this.#line(lineId);
    this.#device(line, uid);
    this.#assertReady(line);
    try {
      if (line.kind === 'artnet') await this.#ensureArtnet();
      return await run(line);
    } catch (error) {
      throw rdmFailure(error);
    }
  }

  async #changed(line: LineRuntime, uid: string): Promise<RdmDeviceView> {
    const view = await this.#view(line, this.#device(line, uid));
    this.#publish({ type: 'device', lineId: line.id, device: view });
    return view;
  }

  async identify(lineId: string, uid: string, on: boolean): Promise<void> {
    await this.#op(lineId, uid, (line) => line.controller.identify(normalizeUid(uid), on));
  }

  async setAddress(lineId: string, uid: string, address: number): Promise<RdmDeviceView> {
    return this.#op(lineId, uid, async (line) => {
      const actual = await line.controller.setStartAddress(normalizeUid(uid), address);
      if (actual !== address) {
        throw BeaconError.conflict(`The device reports start address ${actual} after the change`);
      }
      return this.#changed(line, uid);
    });
  }

  async setPersonality(lineId: string, uid: string, personality: number): Promise<RdmDeviceView> {
    return this.#op(lineId, uid, async (line) => {
      await line.controller.setPersonality(normalizeUid(uid), personality);
      return this.#changed(line, uid);
    });
  }

  async setLabel(lineId: string, uid: string, label: string): Promise<RdmDeviceView> {
    return this.#op(lineId, uid, async (line) => {
      await line.controller.setLabel(normalizeUid(uid), label);
      return this.#changed(line, uid);
    });
  }

  /** Read the device again: labels, version, lamp hours, sensors and status messages. */
  async refresh(lineId: string, uid: string): Promise<RdmDeviceView> {
    return this.#op(lineId, uid, async (line) => {
      const id = normalizeUid(uid);
      await line.controller.describeDevice(id);
      const extras: DeviceExtras = {};
      // Optional parameters: a device that does not have one NACKs it, which is not an error.
      const tolerant = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
        try {
          return await read();
        } catch (error) {
          if (error instanceof RdmNackError || error instanceof RdmError) return undefined;
          throw error;
        }
      };
      const lamp = await tolerant(() => line.controller.getLampHours(id));
      if (lamp !== undefined) extras.lampHours = lamp;
      const sensors = await tolerant(() => line.controller.getSensors(id));
      if (sensors && sensors.length > 0) extras.sensors = sensorViews(sensors);
      const status = [];
      for (const kind of ['advisory', 'warning', 'error'] as const) {
        status.push(...((await tolerant(() => line.controller.getStatusMessages(id, kind))) ?? []));
      }
      extras.status = statusViews(status);
      line.extras.set(id, extras);
      return this.#changed(line, uid);
    });
  }
}
