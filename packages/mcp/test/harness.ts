import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeEngine, createServer } from '@beacon/server';
import type { BeaconServer } from '@beacon/server';

export interface Harness {
  server: BeaconServer;
  baseUrl: string;
  /** An API token with the Programmer role. */
  token: string;
  tokenId: string;
}

const cleanups: (() => Promise<void> | void)[] = [];

export async function disposeAll(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

export function onDispose(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

/** A real Beacon on a free loopback port with an open show and a Programmer token. */
export async function startBeacon(): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-mcp-shim-'));
  const server = createServer({
    dataDir,
    logLevel: 'silent',
    engine: new FakeEngine(),
    host: '127.0.0.1',
    port: 0,
  });
  const baseUrl = await server.listen();
  cleanups.push(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await server.services.auth.createUser({
    name: 'admin',
    role: 'admin',
    credential: { kind: 'pin', secret: '4321' },
  });
  const login = await server.app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: { name: 'admin', pin: '4321' },
  });
  const cookie = `beacon_session=${login.cookies.find((c) => c.name === 'beacon_session')?.value ?? ''}`;
  const command = async (name: string, payload: object): Promise<Record<string, unknown>> => {
    const res = await server.app.inject({
      method: 'POST',
      url: `/api/v1/commands/${name}`,
      headers: { cookie },
      payload,
    });
    if (res.statusCode !== 200) throw new Error(`${name} failed: ${res.body}`);
    return res.json<Record<string, unknown>>();
  };
  const venue = await command('venue.create', { name: 'Main Sanctuary' });
  const show = await command('show.create', { name: 'Sunday Service', venueId: venue['id'] });
  await command('show.open', { showId: show['id'] });
  const created = await server.app.inject({
    method: 'POST',
    url: '/api/v1/tokens',
    headers: { cookie },
    payload: { name: 'shim test', role: 'programmer' },
  });
  const body = created.json<{ token: { id: string }; secret: string }>();
  return { server, baseUrl, token: body.secret, tokenId: body.token.id };
}
