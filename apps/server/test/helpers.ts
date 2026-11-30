import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Role, Show, Venue } from '@beacon/core';
import { FakeUdpNetwork } from '@beacon/protocols';
import { createServer } from '../src/server.js';
import type { BeaconServer, ServerOptions } from '../src/server.js';

export interface TestServer extends BeaconServer {
  dataDir: string;
  /** Close the server and delete its data directory. */
  dispose(): Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];

/** Register with `afterEach(disposeAll)` so every server and temp dir is cleaned up. */
export async function disposeAll(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export function makeTempDir(prefix = 'beacon-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
    return Promise.resolve();
  });
  return dir;
}

/** Run `fn` during `disposeAll` (last registered runs first). */
export function onDispose(fn: () => Promise<void> | void): void {
  cleanups.push(async () => {
    await fn();
  });
}

/**
 * Create a server and wait until it is ready (which starts its engine). `prepare` runs before
 * that, e.g. to store settings the engine reads at start-up.
 */
export async function makeServer(
  options: Partial<ServerOptions> = {},
  prepare?: (server: BeaconServer) => void,
): Promise<TestServer> {
  const dataDir = options.dataDir ?? makeTempDir();
  const udp = new FakeUdpNetwork();
  const server = createServer({
    dataDir,
    logLevel: 'silent',
    // A free port, so tests that really listen don't collide when files run in parallel.
    port: 0,
    ...options,
    hardware: {
      // Art-Net discovery polls by itself: never let a test reach the real network. A test that
      // names an `artnetPort` talks to a real socket on it (and configures no Art-Net output).
      ...(options.hardware?.artnetPort === undefined
        ? { artnetSocket: () => udp.createSocket('10.255.0.1') }
        : {}),
      ...options.hardware,
    },
  });
  prepare?.(server);
  await server.app.ready();
  const testServer: TestServer = {
    ...server,
    dataDir,
    async dispose() {
      await server.close();
    },
  };
  cleanups.push(() => server.close());
  return testServer;
}

export interface ApiOptions {
  cookie?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  remoteAddress?: string;
  query?: Record<string, string>;
}

export interface ApiResponse<T = unknown> {
  status: number;
  body: T;
  headers: Record<string, unknown>;
  cookies: { name: string; value: string }[];
}

export async function api<T = unknown>(
  server: BeaconServer,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  options: ApiOptions = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie) headers['cookie'] = options.cookie;
  if (options.token) headers['authorization'] = `Bearer ${options.token}`;
  const response = await server.app.inject({
    method,
    url: url.startsWith('/') ? url : `/api/v1/${url}`,
    headers,
    ...(options.body !== undefined ? { payload: options.body as object } : {}),
    ...(options.remoteAddress ? { remoteAddress: options.remoteAddress } : {}),
    ...(options.query ? { query: options.query } : {}),
  });
  let body: unknown = response.body;
  if (String(response.headers['content-type'] ?? '').includes('json') && response.body) {
    body = JSON.parse(response.body) as unknown;
  }
  return {
    status: response.statusCode,
    body: body as T,
    headers: response.headers,
    cookies: response.cookies.map((c) => ({ name: c.name, value: c.value })),
  };
}

export const v1 = (path: string): string => `/api/v1${path}`;

/** Create a user directly and sign in over REST; returns the cookie header value. */
export async function createUserAndLogin(
  server: BeaconServer,
  role: Role,
  name = `${role}-user`,
  pin = '4321',
): Promise<{ cookie: string; userId: string; name: string; pin: string }> {
  const user = await server.services.auth.createUser({
    name,
    role,
    credential: { kind: 'pin', secret: pin },
  });
  const res = await api(server, 'POST', v1('/auth/login'), { body: { name, pin } });
  if (res.status !== 200) throw new Error(`login failed: ${JSON.stringify(res.body)}`);
  const session = res.cookies.find((c) => c.name === 'beacon_session');
  if (!session) throw new Error('no session cookie');
  return { cookie: `beacon_session=${session.value}`, userId: user.id, name, pin };
}

/** Create a token through the service layer (as the given creator) and return its secret. */
export async function createToken(
  server: BeaconServer,
  adminCookie: string,
  body: { name?: string; role?: Role; permissions?: string[]; expiresAt?: string },
): Promise<{ secret: string; id: string }> {
  const res = await api<{ token: { id: string }; secret: string }>(server, 'POST', v1('/tokens'), {
    cookie: adminCookie,
    body: { name: 'test token', ...body },
  });
  if (res.status !== 201) throw new Error(`token create failed: ${JSON.stringify(res.body)}`);
  return { secret: res.body.secret, id: res.body.token.id };
}

export async function createVenue(
  server: BeaconServer,
  cookie: string,
  name = 'Main Sanctuary',
): Promise<Venue> {
  const res = await api<Venue>(server, 'POST', v1('/commands/venue.create'), {
    cookie,
    body: { name },
  });
  if (res.status !== 200) throw new Error(`venue.create failed: ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createShow(
  server: BeaconServer,
  cookie: string,
  venueId: string,
  name = 'Sunday Service',
): Promise<Show> {
  const res = await api<Show>(server, 'POST', v1('/commands/show.create'), {
    cookie,
    body: { name, venueId },
  });
  if (res.status !== 200) throw new Error(`show.create failed: ${JSON.stringify(res.body)}`);
  return res.body;
}
