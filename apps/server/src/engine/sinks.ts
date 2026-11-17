import { outputConfigSchema } from '@beacon/core';
import type { OutputSink, SinkContext } from '@beacon/engine';
import { ArtNetTransport, SacnTransport, listIPv4Interfaces } from '@beacon/protocols';
import type { OutputTransport } from '@beacon/protocols';
import { planOutputs } from './output-plan.js';
import type { ArtNetPlan, InterfaceInfo, SacnPlan, TransportPlan } from './output-plan.js';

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

  constructor(
    transport: OutputTransport,
    plan: TransportPlan,
    options: {
      index: number;
      sync: boolean;
      statsEveryFrames: number;
      onStats?: (message: OutputStatsMessage) => void;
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
  }

  open(): Promise<void> {
    return this.transport.open();
  }

  send(universe: number, data: Uint8Array): void {
    const wires = this.routes[universe];
    if (wires === undefined) return;
    for (let i = 0; i < wires.length; i++) this.transport.send(wires[i] as number, data);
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
      });
    }
  }

  close(): Promise<void> {
    return this.transport.close();
  }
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
): OutputSink[] {
  const parsed = outputConfigSchema.parse(config);
  const plan = planOutputs(parsed, { universeCount: context.universeCount, interfaces });
  if (plan.problems.length > 0) {
    throw new Error(`Invalid output configuration: ${plan.problems.join('; ')}`);
  }
  const statsEveryFrames = Math.round(context.frameRateHz);
  return plan.transports.map((transportPlan, index) => {
    const isSacn = transportPlan.protocol === 'sacn';
    const transport = isSacn ? sacnTransport(transportPlan) : artnetTransport(transportPlan);
    return new TransportSink(transport, transportPlan, {
      index,
      sync: isSacn ? transportPlan.syncUniverse !== undefined : transportPlan.sync,
      statsEveryFrames,
      onStats: (message) => {
        context.emit(message);
      },
    });
  });
}

/** The sink module contract (`SinkFactory`). */
export function createSinks(config: unknown, context: SinkContext): OutputSink[] {
  return buildSinks(config, context);
}
