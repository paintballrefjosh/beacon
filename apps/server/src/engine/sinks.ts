import { outputConfigSchema } from '@beacon/core';
import type { OutputSink, SinkContext } from '@beacon/engine';
import {
  ArtNetTransport,
  SacnTransport,
  createEnttecSink,
  listIPv4Interfaces,
} from '@beacon/protocols';
import type {
  EnttecSink,
  EnttecSinkConfig,
  EnttecSinkDeps,
  EnttecSinkMessage,
  OutputTransport,
} from '@beacon/protocols';
import { planOutputs } from './output-plan.js';
import type {
  ArtNetPlan,
  ArtnetRouteTable,
  EnttecPlan,
  InterfaceInfo,
  SacnPlan,
  TransportPlan,
} from './output-plan.js';

/**
 * Engine sink module: this file is loaded by the engine **worker** (`EngineConfig.sinkModule`)
 * and exports `createSinks(config, context)`, where `config` is a validated `OutputConfig`
 * (SPEC §8.1). It adapts the `@beacon/protocols` transports to the engine's `OutputSink`
 * contract.
 *
 * It must load in both modes the worker runs in: source mode (Vitest, tsx; the worker gets
 * `--conditions=@beacon/source` so `@beacon/*` resolve to TypeScript, and Node strips types
 * natively) and built mode (`node dist/main.js`). Hence: erasable TypeScript syntax only (no
 * enums, namespaces or constructor parameter properties) in this file and `output-plan.ts`.
 */

/** Payload a sink posts to the host about once per second (`SinkContext.emit`). */
export interface OutputStatsMessage {
  kind: 'output-stats';
  /** Index of the transport within this engine run. */
  index: number;
  protocol: 'sacn' | 'artnet';
  packetsSent: number;
  errors: number;
  lastError: string | null;
  /** Engine frames this sink has seen since it opened (with `at`, gives frames per second). */
  frames: number;
  /** Epoch milliseconds when the sink took the sample. */
  at: number;
}

/** Sink command that replaces the Art-Net routing of a running engine. */
export interface ArtnetRoutesCommand {
  kind: 'artnet-routes';
  routes: ArtnetRouteTable;
}

function isArtnetRoutes(payload: unknown): payload is ArtnetRoutesCommand {
  return (payload as { kind?: unknown } | null)?.kind === 'artnet-routes';
}

/**
 * One network transport plus the routes that feed it. The engine calls `send(universe, data)` for
 * every universe every frame; universes without a route are ignored. Each route is a distinct
 * (transport, wire universe) pair, so the transports' "one send per universe per tick"
 * constraint holds (the engine sends one frame per universe per tick).
 */
export class TransportSink implements OutputSink {
  private readonly transport: OutputTransport;
  private readonly routes: (readonly number[] | undefined)[];
  private readonly sync: boolean;
  private readonly onStats: ((message: OutputStatsMessage) => void) | undefined;
  private readonly index: number;
  private readonly statsEveryFrames: number;
  private frames = 0;
  private readonly planId: string | undefined;

  constructor(
    transport: OutputTransport,
    plan: TransportPlan,
    options: {
      index: number;
      sync: boolean;
      statsEveryFrames: number;
      onStats?: (message: OutputStatsMessage) => void;
      /** The Art-Net routing in effect when the sink starts. */
      artnetRoutes?: ArtnetRouteTable | undefined;
    },
  ) {
    this.transport = transport;
    this.sync = options.sync;
    this.index = options.index;
    this.statsEveryFrames = Math.max(1, options.statsEveryFrames);
    this.onStats = options.onStats;
    this.routes = [];
    const byUniverse = new Map<number, number[]>();
    for (const route of plan.routes) {
      const list = byUniverse.get(route.universe) ?? [];
      list.push(route.wireUniverse);
      byUniverse.set(route.universe, list);
    }
    for (const [universe, wires] of byUniverse) this.routes[universe] = wires;
    this.planId = plan.protocol === 'artnet' ? plan.id : undefined;
    if (options.artnetRoutes) this.applyArtnetRoutes(options.artnetRoutes);
  }

  /** Discovery or an override changed: new destinations from the next frame on. */
  onCommand(payload: unknown): void {
    if (isArtnetRoutes(payload)) this.applyArtnetRoutes(payload.routes);
  }

  private applyArtnetRoutes(table: ArtnetRouteTable): void {
    if (this.planId === undefined) return;
    const routing = table[this.planId];
    (this.transport as ArtNetTransport).setRouting(
      routing
        ? {
            destinations: routing.destinations,
            remaps: routing.remaps.map((remap) => ({
              source: remap.universe,
              portAddress: remap.portAddress,
              addresses: remap.addresses,
              port: remap.port,
            })),
          }
        : {},
    );
  }

  open(): Promise<void> {
    return this.transport.open();
  }

  send(universe: number, data: Uint8Array): void {
    const wires = this.routes[universe];
    if (wires === undefined) return;
    for (let i = 0; i < wires.length; i++) this.transport.send(wires[i] as number, data);
    this.transport.sendRemapped?.(universe, data);
  }

  frameEnd(): void {
    if (this.sync) this.transport.sync?.();
    if (this.onStats && ++this.frames % this.statsEveryFrames === 0) {
      const { packetsSent, errors, lastError } = this.transport.stats;
      this.onStats({
        kind: 'output-stats',
        index: this.index,
        protocol: this.transport.kind,
        packetsSent,
        errors,
        lastError: lastError ? lastError.message : null,
        frames: this.frames,
        at: Date.now(),
      });
    }
  }

  close(): Promise<void> {
    return this.transport.close();
  }
}

/** A message of an Enttec sink, tagged with the output it came from. */
export type TaggedEnttecMessage = EnttecSinkMessage & { outputId: string };

/** Microseconds per DMX USB Pro timing unit (break and mark-after-break). */
const ENTTEC_UNIT_US = 10.67;

const clampInt = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.round(value)));

/** The `@beacon/protocols` sink configuration for a planned Enttec output. */
export function enttecSinkConfig(
  plan: EnttecPlan,
  input: { universe: number } | undefined,
): EnttecSinkConfig {
  const config: EnttecSinkConfig = { universe: plan.universe };
  if (plan.serialNumber !== undefined) config.serialNumber = plan.serialNumber;
  if (plan.path !== undefined) config.path = plan.path;
  const params: NonNullable<EnttecSinkConfig['params']> = {};
  if (plan.breakUs !== undefined)
    params.breakUnits = clampInt(plan.breakUs / ENTTEC_UNIT_US, 9, 127);
  if (plan.mabUs !== undefined) params.mabUnits = clampInt(plan.mabUs / ENTTEC_UNIT_US, 1, 127);
  if (plan.rateHz !== undefined) {
    params.refreshRate = plan.rateHz;
    config.maxRateHz = plan.rateHz;
  }
  if (Object.keys(params).length > 0) config.params = params;
  if (input) config.input = { universe: input.universe };
  return config;
}

/**
 * An Enttec widget as an engine sink: the protocol sink plus the output id. Messages it posts
 * carry `outputId`, and it only answers sink commands addressed to it (`outputId` on the
 * command), since the engine hands every command to every sink.
 */
export class EnttecOutputSink implements OutputSink {
  readonly id: string;
  private readonly sink: EnttecSink;

  constructor(
    plan: EnttecPlan,
    options: {
      input?: { universe: number } | undefined;
      emit: (message: TaggedEnttecMessage) => void;
      deps?: Omit<EnttecSinkDeps, 'emit'>;
    },
  ) {
    this.id = plan.id;
    this.sink = createEnttecSink(enttecSinkConfig(plan, options.input), {
      ...options.deps,
      emit: (message) => {
        options.emit({ ...message, outputId: plan.id });
      },
    });
  }

  open(): Promise<void> {
    return this.sink.open();
  }

  send(universe: number, data: Uint8Array): void {
    this.sink.send(universe, data);
  }

  onCommand(payload: unknown): void {
    const target = (payload as { outputId?: unknown } | null)?.outputId;
    if (target === this.id) this.sink.onCommand(payload);
  }

  close(): Promise<void> {
    return this.sink.close();
  }
}

/** `config.enttecInputs`: which Enttec outputs also read input, and into which universe. */
function readEnttecInputs(config: unknown): Map<string, { universe: number }> {
  const out = new Map<string, { universe: number }>();
  const list = (config as { enttecInputs?: unknown } | null)?.enttecInputs;
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const { outputId, universe } = (item ?? {}) as { outputId?: unknown; universe?: unknown };
    if (typeof outputId === 'string' && typeof universe === 'number') {
      out.set(outputId, { universe });
    }
  }
  return out;
}

function sacnTransport(plan: SacnPlan): SacnTransport {
  return new SacnTransport({
    sourceName: plan.sourceName,
    priority: plan.priority,
    mode: plan.mode,
    preview: plan.preview,
    ...(plan.port !== undefined ? { port: plan.port } : {}),
    ...(plan.interfaceAddress !== undefined ? { interfaceAddress: plan.interfaceAddress } : {}),
    ...(plan.mode === 'unicast' ? { unicastDestinations: plan.unicastDestinations } : {}),
    ...(plan.syncUniverse !== undefined ? { syncUniverse: plan.syncUniverse } : {}),
  });
}

function artnetTransport(plan: ArtNetPlan): ArtNetTransport {
  return new ArtNetTransport({
    mode: plan.mode,
    // Beacon never broadcasts by itself: only an Admin's explicit choice does.
    broadcastUnrouted: plan.broadcast,
    ...(plan.port !== undefined ? { port: plan.port } : {}),
    ...(plan.interfaceAddress !== undefined ? { interfaceAddress: plan.interfaceAddress } : {}),
    ...(plan.mode === 'unicast' ? { unicastDestinations: plan.unicastDestinations } : {}),
  });
}

/** Build the sinks for an output configuration. Throws if the configuration cannot run. */
export function buildSinks(
  config: unknown,
  context: Pick<SinkContext, 'universeCount' | 'frameRateHz' | 'emit'>,
  interfaces: readonly InterfaceInfo[] = listIPv4Interfaces(),
  enttecDeps?: Omit<EnttecSinkDeps, 'emit'>,
): OutputSink[] {
  const parsed = outputConfigSchema.parse(config);
  const plan = planOutputs(parsed, { universeCount: context.universeCount, interfaces });
  if (plan.problems.length > 0) {
    throw new Error(`Invalid output configuration: ${plan.problems.join('; ')}`);
  }
  const statsEveryFrames = Math.round(context.frameRateHz);
  const enttecInputs = readEnttecInputs(config);
  const artnetRoutes = (config as { artnetRoutes?: ArtnetRouteTable }).artnetRoutes;
  const enttecSinks = plan.enttec.map(
    (enttecPlan) =>
      new EnttecOutputSink(enttecPlan, {
        input: enttecInputs.get(enttecPlan.id),
        emit: (message) => {
          context.emit(message);
        },
        ...(enttecDeps ? { deps: enttecDeps } : {}),
      }),
  );
  const transportSinks = plan.transports.map((transportPlan, index) => {
    const isSacn = transportPlan.protocol === 'sacn';
    const transport = isSacn ? sacnTransport(transportPlan) : artnetTransport(transportPlan);
    return new TransportSink(transport, transportPlan, {
      index,
      sync: isSacn ? transportPlan.syncUniverse !== undefined : transportPlan.sync,
      statsEveryFrames,
      artnetRoutes,
      onStats: (message) => {
        context.emit(message);
      },
    });
  });
  return [...transportSinks, ...enttecSinks];
}

/** The sink module contract (`SinkFactory`). */
export function createSinks(config: unknown, context: SinkContext): OutputSink[] {
  return buildSinks(config, context);
}
