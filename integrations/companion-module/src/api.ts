import { BeaconClient } from '@beacon/client';
import type { BeaconSocket, Me, ServerStatus } from '@beacon/client';
import type { CommandDescriptor, PlaybackState } from '@beacon/core';
import { z } from 'zod';
import type { ConnectionOptions } from './config.js';

/** The slice of the client's WebSocket that the module uses (tests substitute a fake). */
export type SocketLike = Pick<
  BeaconSocket,
  'state' | 'connect' | 'close' | 'subscribe' | 'on' | 'rawCommand'
>;

/** Everything the module needs from a Beacon server; see {@link createBeaconApi}. */
export interface BeaconApi {
  me(): Promise<Me>;
  status(): Promise<ServerStatus>;
  playback(): Promise<PlaybackState>;
  /** Name of a show, or '' when it cannot be read. */
  showName(showId: string): Promise<string>;
  /** cuelist id -> cue number -> cue name (empty when it cannot be read). */
  cueNames(): Promise<Map<string, Map<string, string>>>;
  commands(): Promise<CommandDescriptor[]>;
  /** Run a command over REST. */
  runCommand(name: string, input: unknown): Promise<unknown>;
  /** A new, not yet connected WebSocket sharing the credentials. */
  createSocket(): SocketLike;
}

const cuelistsWithCuesSchema = z.array(
  z.looseObject({
    id: z.string(),
    cues: z.array(z.looseObject({ number: z.string(), name: z.string() })).default([]),
  }),
);

const REST_TIMEOUT_MS = 8000;

let selfSignedEnabled = false;

/**
 * Companion runs every module in its own process, so relaxing certificate checking here only
 * affects this module's connection to Beacon.
 */
function applySelfSigned(allow: boolean): void {
  if (allow) {
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    selfSignedEnabled = true;
  } else if (selfSignedEnabled) {
    delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    selfSignedEnabled = false;
  }
}

/** The real {@link BeaconApi}: `@beacon/client` over HTTP(S) and WebSocket. */
export function createBeaconApi(options: ConnectionOptions): BeaconApi {
  applySelfSigned(options.allowSelfSigned);
  const client = new BeaconClient({
    baseUrl: options.baseUrl,
    token: options.token,
    timeoutMs: REST_TIMEOUT_MS,
  });
  return {
    me: () => client.me(),
    status: () => client.status(),
    playback: () => client.getPlayback(),
    async showName(showId) {
      try {
        return (await client.getShow(showId as Parameters<typeof client.getShow>[0])).name;
      } catch {
        return '';
      }
    },
    async cueNames() {
      const names = new Map<string, Map<string, string>>();
      try {
        const lists = await client.request('GET', '/cuelists', {
          query: { include: 'cues' },
          schema: cuelistsWithCuesSchema,
        });
        for (const list of lists) {
          names.set(list.id, new Map(list.cues.map((cue) => [cue.number, cue.name])));
        }
      } catch {
        // Next-cue names are a nicety; the rest keeps working without them.
      }
      return names;
    },
    commands: () => client.listCommands(),
    runCommand: (name, input) => client.rawCommand(name, input),
    createSocket: () =>
      client.createSocket({ reconnect: { minDelayMs: 1000, maxDelayMs: 10_000 } }),
  };
}
