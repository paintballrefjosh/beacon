import type { BeaconClient } from '@beacon/client';
import { BeaconError, newId, venuePlanSchema } from '@beacon/core';
import type {
  Fixture,
  FixtureId,
  FixtureModeId,
  FixtureProfile,
  FixtureProfileId,
  Role,
} from '@beacon/core';
import { render } from '@testing-library/react';
import type { RenderResult } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { AuthProvider, useAuth } from '../src/api/session.js';
import { ToastProvider } from '../src/ui/toast.js';
import { FakeSocket, makeMe } from './helpers.js';

export function makeProfile(
  overrides: Partial<Pick<FixtureProfile, 'manufacturer' | 'model' | 'shortName'>> = {},
): FixtureProfile {
  return {
    id: newId<FixtureProfileId>(),
    manufacturer: 'Chauvet',
    model: 'SlimPAR 56',
    shortName: 'SlimPAR',
    revision: '1',
    source: 'user',
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: '3-channel',
        footprint: 3,
        channels: [
          { offset: 0, attribute: 'ColorAdd_R', name: 'Red', resolution: 8, default: 0 },
          { offset: 1, attribute: 'ColorAdd_G', name: 'Green', resolution: 8, default: 0 },
          { offset: 2, attribute: 'ColorAdd_B', name: 'Blue', resolution: 8, default: 0 },
        ],
      },
      {
        id: newId<FixtureModeId>(),
        name: '7-channel',
        footprint: 7,
        channels: [
          { offset: 0, attribute: 'Dimmer', name: 'Master', resolution: 8, default: 1 },
          { offset: 1, attribute: 'ColorAdd_R', resolution: 8, default: 0 },
          { offset: 2, attribute: 'ColorAdd_G', resolution: 8, default: 0 },
          { offset: 3, attribute: 'ColorAdd_B', resolution: 8, default: 0 },
          {
            offset: 4,
            attribute: 'Shutter1Strobe',
            resolution: 8,
            default: 0,
            capabilities: [
              { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
              {
                id: 'strobe',
                name: 'Strobe slow to fast',
                kind: 'strobe',
                dmxFrom: 10,
                dmxTo: 255,
              },
            ],
          },
          { offset: 5, attribute: 'Control1', resolution: 8, default: 0 },
          { offset: 6, attribute: 'Control2', resolution: 8, default: 0 },
        ],
      },
    ],
    ...overrides,
  };
}

export function makeFixture(
  profile: FixtureProfile,
  fields: { number: number; name: string; universe?: number; address?: number; modeIndex?: number },
): Fixture {
  const mode = profile.modes[fields.modeIndex ?? 0];
  if (!mode) throw new Error('no such mode');
  return {
    id: newId<FixtureId>(),
    number: fields.number,
    name: fields.name,
    profileId: profile.id,
    modeId: mode.id,
    patch:
      fields.universe !== undefined && fields.address !== undefined
        ? { universe: fields.universe, address: fields.address }
        : null,
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    invertPan: false,
    invertTilt: false,
    swapPanTilt: false,
    panOffsetDeg: 0,
    tiltOffsetDeg: 0,
    dimmerCurve: 'linear',
  };
}

export interface RecordedCall {
  name: string;
  input: Record<string, unknown>;
}

export interface RecordedRequest {
  method: string;
  path: string;
  options: Record<string, unknown> | undefined;
}

type CommandHandler = (input: Record<string, unknown>) => unknown;

/**
 * A scripted server for the rig panels: serves the read routes from in-memory lists, records every
 * command and REST write, and lets a test script the answer to a command (including failures).
 */
export class FakeRig {
  profiles: FixtureProfile[] = [];
  fixtures: Fixture[] = [];
  conflicts: unknown[] = [];
  history = { undo: [] as unknown[], redo: [] as unknown[] };
  library: { available: boolean; entries: unknown[]; details: Record<string, unknown> } = {
    available: true,
    entries: [],
    details: {},
  };
  rdm: { lines: unknown[]; devices: Record<string, unknown[]> } = { lines: [], devices: {} };
  importResult: unknown = null;
  importError: Error | null = null;
  nextFree: unknown = { universe: 1, length: 3, address: 1, suggestion: null };
  readonly calls: RecordedCall[] = [];
  readonly requests: RecordedRequest[] = [];
  readonly handlers = new Map<string, CommandHandler>();

  on(name: string, handler: CommandHandler): void {
    this.handlers.set(name, handler);
  }

  callsOf(name: string): RecordedCall[] {
    return this.calls.filter((c) => c.name === name);
  }

  requestsTo(method: string, path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.method === method && r.path === path);
  }

  private readonly read = (method: string, path: string, options?: Record<string, unknown>) => {
    this.requests.push({ method, path, options });
    if (method === 'GET') {
      if (path === '/profiles') return structuredClone(this.profiles);
      if (path === '/fixtures') return structuredClone(this.fixtures);
      if (path === '/history') return this.history;
      if (path === '/plan') return venuePlanSchema.parse({});
      if (path === '/room-objects') return [];
      if (path === '/patch') {
        return { universes: [], unpatched: [], conflicts: this.conflicts };
      }
      if (path === '/patch/next-free') return this.nextFree;
      if (path === '/rdm/lines') return this.rdm.lines;
      if (path.startsWith('/rdm/lines/') && path.endsWith('/devices')) {
        const id = decodeURIComponent(path.slice('/rdm/lines/'.length, -'/devices'.length));
        return this.rdm.devices[id] ?? [];
      }
      if (path === '/library/status') {
        return {
          available: this.library.available,
          counts: { ofl: this.library.entries.length, user: 0, total: this.library.entries.length },
          manufacturers: 1,
        };
      }
      if (path === '/library/manufacturers') {
        return {
          available: this.library.available,
          manufacturers: [{ name: 'Chauvet DJ', count: 1 }],
        };
      }
      if (path === '/library/search') {
        const params = options?.['query'] as { q?: string; source?: string } | undefined;
        const query = (params?.q ?? '').toLowerCase();
        const results = this.library.entries.filter(
          (e) =>
            JSON.stringify(e).toLowerCase().includes(query) &&
            (params?.source === undefined || (e as { source?: string }).source === params.source),
        );
        return { available: this.library.available, results };
      }
      if (path.startsWith('/library/fixtures/')) {
        const key = decodeURIComponent(path.slice('/library/fixtures/'.length));
        const detail = this.library.details[key];
        if (!detail) return Promise.reject(BeaconError.notFound('no such fixture'));
        return detail;
      }
    }
    if (method === 'POST' && path === '/library/import') {
      if (this.importError) return Promise.reject(this.importError);
      return this.importResult;
    }
    if (method === 'POST' && path === '/library/user')
      return { key: 'user/chauvet/slimpar', created: true };
    if (method === 'DELETE' && path.startsWith('/library/user/')) return {};
    throw new Error(`FakeRig: unexpected ${method} ${path}`);
  };

  readonly client = (): BeaconClient => {
    const me = makeMe('admin');
    const impl = {
      setupStatus: () => Promise.resolve({ needsSetup: false }),
      me: () => Promise.resolve(me),
      login: () => Promise.resolve(),
      setup: () => Promise.resolve(),
      logout: () => Promise.resolve(),
      request: (method: string, path: string, options?: Record<string, unknown>) => {
        try {
          return Promise.resolve(this.read(method, path, options));
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
      command: (def: { name: string }, input: Record<string, unknown>) => {
        this.calls.push({ name: def.name, input });
        const handler = this.handlers.get(def.name);
        try {
          return Promise.resolve(handler ? handler(input) : {});
        } catch (error) {
          return Promise.reject(error instanceof Error ? error : new Error(String(error)));
        }
      },
    };
    return impl as unknown as BeaconClient;
  };
}

function Gate({ children }: { children: ReactElement }) {
  const auth = useAuth();
  return auth.state.status === 'authenticated' ? children : null;
}

/** Render `ui` as a signed-in user of `role` against a FakeRig (default: admin). */
export function renderSignedIn(
  ui: ReactElement,
  options: { rig: FakeRig; role?: Role },
): RenderResult & { queryClient: QueryClient } {
  const role = options.role ?? 'admin';
  const client = options.rig.client();
  if (role !== 'admin') {
    const me = makeMe(role);
    (client as unknown as { me: () => Promise<unknown> }).me = () => Promise.resolve(me);
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  const socket = new FakeSocket();
  const result = render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthProvider client={client} createSocket={() => socket.asSocket()}>
          <Gate>{ui}</Gate>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return Object.assign(result, { queryClient });
}

/** The error the server sends when a patch would overlap (CONFLICT with `details.overlaps`). */
export function overlapError(
  a: { number: number; name: string },
  b: { number: number; name: string },
): BeaconError {
  return new BeaconError('CONFLICT', 'Fixtures overlap', {
    details: {
      overlaps: [
        {
          universe: 1,
          from: 5,
          to: 6,
          fixtures: [
            { id: 'a', number: a.number, name: a.name },
            { id: 'b', number: b.number, name: b.name },
          ],
        },
      ],
    },
  });
}
