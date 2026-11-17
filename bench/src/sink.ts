import { SacnTransport } from '@beacon/protocols';
import type { OutputSink, SinkContext } from '@beacon/engine';

/**
 * Engine sink module for the benchmark: real sACN (E1.31) unicast to 127.0.0.1 for universes
 * 1..N through one `SacnTransport` (real packet encoding, real `dgram` sends). The destination
 * port is a discard port nobody listens on unless the benchmark runs with `--receiver`.
 *
 * Loaded inside the engine worker, so it must stay within erasable TypeScript syntax.
 */

export interface BenchSinkConfig {
  /** Number of universes to send (1..N). */
  universes: number;
  /** UDP destination port on 127.0.0.1. */
  port: number;
}

/** Posted to the host once per second and once on close. */
export interface BenchSinkStats {
  kind: 'bench-sink';
  final: boolean;
  packetsSent: number;
  errors: number;
}

export function createSinks(config: unknown, context: SinkContext): OutputSink[] {
  const { universes, port } = config as BenchSinkConfig;
  const destinations: Record<number, string[]> = {};
  for (let u = 1; u <= universes; u++) destinations[u] = ['127.0.0.1'];
  const transport = new SacnTransport({
    sourceName: 'Beacon bench',
    mode: 'unicast',
    unicastDestinations: destinations,
    port,
  });
  const statsEvery = Math.round(context.frameRateHz);
  let frames = 0;
  const report = (final: boolean): void => {
    const { packetsSent, errors } = transport.stats;
    context.emit({ kind: 'bench-sink', final, packetsSent, errors } satisfies BenchSinkStats);
  };
  return [
    {
      open: () => transport.open(),
      send: (universe, data) => {
        transport.send(universe, data);
      },
      frameEnd: () => {
        if (++frames % statsEvery === 0) report(false);
      },
      close: async () => {
        await transport.close();
        report(true);
      },
    },
  ];
}
