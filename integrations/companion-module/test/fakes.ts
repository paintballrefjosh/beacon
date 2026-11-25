import { BeaconError } from '@beacon/core';
import type { CommandDescriptor, PlaybackState } from '@beacon/core';
import type { Me, ServerStatus } from '@beacon/client';
import type { BeaconApi, SocketLike } from '../src/api.js';

type Handler = (data: never) => void;
type ListenerMap = Record<string, ((value: never) => void)[]>;

/** A WebSocket stand-in: tests push events and connection states into it. */
export class FakeSocket {
  state: 'connecting' | 'open' | 'reconnecting' | 'closed' = 'connecting';
  connected = false;
  closed = false;
  readonly handlers = new Map<string, Handler[]>();
  readonly listeners: ListenerMap = {};
  readonly commands: { name: string; input: unknown }[] = [];
  failCommand: Error | null = null;

  connect(): void {
    this.connected = true;
  }

  close(): void {
    this.closed = true;
    this.state = 'closed';
  }

  subscribe(topic: string, handler: Handler): () => void {
    const list = this.handlers.get(topic) ?? [];
    list.push(handler);
    this.handlers.set(topic, list);
    return () => {
      this.handlers.set(
        topic,
        (this.handlers.get(topic) ?? []).filter((h) => h !== handler),
      );
    };
  }

  on(event: string, listener: (value: never) => void): () => void {
    (this.listeners[event] ??= []).push(listener);
    return () => undefined;
  }

  rawCommand(name: string, input: unknown): Promise<unknown> {
    this.commands.push({ name, input });
    if (this.failCommand) return Promise.reject(this.failCommand);
    return Promise.resolve({});
  }

  /** Deliver a topic event (`playback`, `masters`, `tempo`, `show.changes`). */
  emit(topic: string, data: unknown): void {
    for (const handler of this.handlers.get(topic) ?? []) (handler as (d: unknown) => void)(data);
  }

  /** Change the connection state and notify `state` listeners. */
  setState(state: FakeSocket['state']): void {
    this.state = state;
    for (const l of this.listeners['state'] ?? []) (l as (s: string) => void)(state);
  }

  fire(event: string, value?: unknown): void {
    for (const l of this.listeners[event] ?? []) (l as (v: unknown) => void)(value);
  }

  asSocket(): SocketLike {
    return this;
  }
}

export function cuelist(
  number: number,
  overrides: Partial<PlaybackState['cuelists'][number]> = {},
): PlaybackState['cuelists'][number] {
  return {
    cuelistId: `cl-${String(number)}` as never,
    number,
    name: `List ${String(number)}`,
    activeCueId: null,
    activeCueNumber: null,
    activeCueName: null,
    nextCueId: null,
    nextCueNumber: null,
    progress: 1,
    pendingTriggerSec: null,
    master: 1,
    releasing: false,
    paused: false,
    leavingCueId: null,
    leavingFrom: 1,
    ...overrides,
  };
}

export function playbackState(overrides: Partial<PlaybackState> = {}): PlaybackState {
  return {
    programVersion: 1,
    grandMaster: 1,
    blackout: false,
    tempo: { bpm: 120, beatPhase: 0 },
    cuelists: [cuelist(1), cuelist(2)],
    ...overrides,
  };
}

export function descriptor(
  name: string,
  permission: string,
  extra: Partial<CommandDescriptor> = {},
): CommandDescriptor {
  return {
    name,
    title: name,
    description: name,
    category: 'playback',
    permission,
    undoable: false,
    liveOutput: false,
    showEdit: false,
    showLockExempt: false,
    secretInputs: [],
    secretOutputs: [],
    mcp: true,
    readOnly: false,
    destructive: false,
    idempotent: false,
    inputSchema: { type: 'object', properties: {} },
    outputSchema: {},
    ...extra,
  } as CommandDescriptor;
}

/** A scriptable {@link BeaconApi}. Set the `*Error` fields to make a call fail. */
export class FakeApi implements BeaconApi {
  playbackResult = playbackState();
  statusResult: ServerStatus = {
    showLocked: false,
    showLock: { locked: false, by: null, at: null },
    currentShowId: 'show-1' as never,
    serverTime: '2026-01-01T00:00:00Z',
    engine: {},
  };
  meResult = {
    actor: {
      kind: 'token',
      id: 't1',
      displayName: 'Companion',
      role: 'operator',
      permissions: ['show.view', 'playback.run'],
      via: 'api',
    },
    user: null,
    token: null,
  } as unknown as Me;
  commandList: CommandDescriptor[] = [
    descriptor('cuelist.go', 'playback.run', {
      inputSchema: { type: 'object', properties: { cuelistId: {} }, required: ['cuelistId'] },
    }),
    descriptor('cuelist.releaseAll', 'playback.run'),
    descriptor('user.create', 'users.manage'),
  ];
  cueNameResult = new Map<string, Map<string, string>>();
  meError: Error | null = null;
  playbackError: Error | null = null;
  runError: Error | null = null;
  readonly runs: { name: string; input: unknown }[] = [];
  readonly sockets: FakeSocket[] = [];
  playbackCalls = 0;

  me(): Promise<Me> {
    return this.meError ? Promise.reject(this.meError) : Promise.resolve(this.meResult);
  }
  status(): Promise<ServerStatus> {
    return Promise.resolve(this.statusResult);
  }
  playback(): Promise<PlaybackState> {
    this.playbackCalls++;
    return this.playbackError
      ? Promise.reject(this.playbackError)
      : Promise.resolve(structuredClone(this.playbackResult));
  }
  showName(): Promise<string> {
    return Promise.resolve('Sunday Service');
  }
  cueNames(): Promise<Map<string, Map<string, string>>> {
    return Promise.resolve(this.cueNameResult);
  }
  commands(): Promise<CommandDescriptor[]> {
    return Promise.resolve(this.commandList);
  }
  runCommand(name: string, input: unknown): Promise<unknown> {
    this.runs.push({ name, input });
    return this.runError ? Promise.reject(this.runError) : Promise.resolve({});
  }
  createSocket(): SocketLike {
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return socket.asSocket();
  }
  /** The most recent fake socket. */
  get socket(): FakeSocket {
    const last = this.sockets.at(-1);
    if (!last) throw new Error('no socket was created');
    return last;
  }
}

export const unauthorized = (): BeaconError => new BeaconError('UNAUTHORIZED', 'bad token');
export const networkFailure = (): BeaconError =>
  new BeaconError('INTERNAL', 'Cannot reach the server', { details: { network: true } });

/** Let queued promise callbacks run. */
export async function flush(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}
