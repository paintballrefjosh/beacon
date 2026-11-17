import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Role } from '@beacon/core';
import { FakeEngine, createServer } from '@beacon/server';
import type { BeaconServer, ServerOptions } from '@beacon/server';
import { z } from 'zod';
import { BeaconClient } from '../src/index.js';

export interface Harness {
  server: BeaconServer;
  engine: FakeEngine;
  baseUrl: string;
  /** Unauthenticated client. */
  client(): BeaconClient;
}

const cleanups: (() => Promise<void> | void)[] = [];

export async function disposeAll(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

/** Start a real server (FakeEngine, temp data dir) on a free loopback port. */
export async function startServer(options: Partial<ServerOptions> = {}): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-client-test-'));
  const engine = new FakeEngine();
  const server = createServer({
    dataDir,
    logLevel: 'silent',
    engine,
    host: '127.0.0.1',
    port: 0,
    ws: { statsIntervalMs: 100, outputIntervalMs: 20 },
    ...options,
  });
  const baseUrl = await server.listen();
  cleanups.push(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return { server, engine, baseUrl, client: () => new BeaconClient({ baseUrl }) };
}

/** Create a user directly and return a client signed in as them (cookie session). */
export async function signedInClient(
  harness: Harness,
  role: Role,
  name = `${role}-user`,
  pin = '4321',
): Promise<BeaconClient> {
  await harness.server.services.auth.createUser({
    name,
    role,
    credential: { kind: 'pin', secret: pin },
  });
  const client = harness.client();
  await client.login({ name, pin });
  return client;
}

/** Create an API token (as the given Admin client) and return a client that uses it. */
export async function tokenClient(
  harness: Harness,
  admin: BeaconClient,
  body: { role?: Role; permissions?: string[] } = { role: 'admin' },
): Promise<{ client: BeaconClient; id: string; secret: string }> {
  const created = await admin.request('POST', '/tokens', {
    body: { name: 'test token', ...body },
    schema: z.object({ token: z.object({ id: z.string() }), secret: z.string() }),
  });
  return {
    client: new BeaconClient({ baseUrl: harness.baseUrl, token: created.secret }),
    id: created.token.id,
    secret: created.secret,
  };
}

/** Resolve when `check` returns a truthy value (polling), or fail after `timeoutMs`. */
export async function waitFor<T>(
  check: () => T | undefined | false | null,
  timeoutMs = 5000,
  message = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
