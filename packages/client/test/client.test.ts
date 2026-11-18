import {
  BeaconError,
  outputSetChannelTest,
  showCreate,
  showLock,
  showRename,
  systemPing,
  venueCreate,
} from '@beacon/core';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { BeaconClient, isNetworkError } from '../src/index.js';
import { disposeAll, signedInClient, startServer, tokenClient } from './harness.js';

afterEach(disposeAll);

async function rejection(promise: Promise<unknown>): Promise<BeaconError> {
  try {
    await promise;
  } catch (error) {
    if (BeaconError.is(error)) return error;
    throw error;
  }
  throw new Error('expected the promise to reject');
}

describe('BeaconClient auth', () => {
  it('runs first-run setup, keeps the session and logs out', async () => {
    const harness = await startServer();
    const client = harness.client();
    expect(await client.setupStatus()).toEqual({ needsSetup: true });

    const admin = await client.setup({ name: 'Admin', pin: '1234' });
    expect(admin.role).toBe('admin');
    expect(await client.setupStatus()).toEqual({ needsSetup: false });

    // The Set-Cookie of setup is captured, so the session works without a browser.
    const me = await client.me();
    expect(me.user?.name).toBe('Admin');
    expect(me.actor.permissions).toContain('show.lock');

    await client.logout();
    const error = await rejection(client.me());
    expect(error.code).toBe('UNAUTHORIZED');
  });

  it('logs in with name and PIN, and rejects a wrong PIN', async () => {
    const harness = await startServer();
    await harness.server.services.auth.createUser({
      name: 'Sarah',
      role: 'operator',
      credential: { kind: 'pin', secret: '2468' },
    });
    const client = harness.client();
    const wrong = await rejection(client.login({ name: 'Sarah', pin: '0000' }));
    expect(wrong.code).toBe('UNAUTHORIZED');

    const user = await client.login({ name: 'Sarah', pin: '2468' });
    expect(user.role).toBe('operator');
    expect((await client.status()).showLocked).toBe(false);
  });

  it('supports API tokens', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin');
    const { client } = await tokenClient(harness, admin, { role: 'operator' });
    const me = await client.me();
    expect(me.actor.kind).toBe('token');
    expect(me.token?.role).toBe('operator');
  });
});

describe('BeaconClient typed commands', () => {
  it('creates a venue and a show from the core definitions', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin');

    const venue = await admin.command(venueCreate, { name: 'Main Sanctuary' });
    expectTypeOf(venue.name).toEqualTypeOf<string>();
    expect(venue.name).toBe('Main Sanctuary');

    const show = await admin.command(showCreate, { name: 'Sunday', venueId: venue.id });
    expect(show.venueId).toBe(venue.id);

    const renamed = await admin.commandByName('show.rename', { showId: show.id, name: 'Easter' });
    expect(renamed.name).toBe('Easter');
    expect(renamed.id).toBe(show.id);

    expect((await admin.listShows()).map((s) => s.name)).toEqual(['Easter']);
    expect((await admin.getShow(show.id)).name).toBe('Easter');
    expect((await admin.listVenues()).length).toBe(1);
    expect(await admin.listSnapshots(show.id)).toEqual([]);
  });

  it('runs output.setChannelTest and reads the output configuration', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin');
    const out = await admin.command(outputSetChannelTest, { universe: 1, channel: 10, value: 255 });
    expect(out).toEqual({ universe: 1, channel: 10, value: 255 });
    expect(harness.engine.channelCalls).toContainEqual({ universe: 1, channel: 10, value: 255 });

    const ping = await admin.command(systemPing, { echo: 'hi' });
    expect(ping.echo).toBe('hi');

    const config = await admin.getOutputs();
    expect(config.universes.length).toBe(16);
    const interfaces = await admin.outputInterfaces();
    expect(Array.isArray(interfaces)).toBe(true);
    const saved = await admin.putOutputs({ ...config, frameRateHz: 30 });
    expect(saved.frameRateHz).toBe(30);
    expect((await admin.getSettings()).outputs.frameRateHz).toBe(30);
    expect((await admin.listCommands()).some((c) => c.name === 'show.create')).toBe(true);
  });

  it('rejects inputs that do not match the schema at the type level', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin');
    // @ts-expect-error venueId is required
    const call = admin.command(showCreate, { name: 'No venue' });
    const error = await rejection(call);
    expect(error.code).toBe('VALIDATION');
    expect(error.issues?.some((issue) => issue.path.includes('venueId'))).toBe(true);
  });
});

describe('BeaconClient error mapping', () => {
  it('maps FORBIDDEN, NOT_FOUND, VALIDATION and SHOW_LOCKED to BeaconError', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin');
    const operator = await signedInClient(harness, 'operator');
    const venue = await admin.command(venueCreate, { name: 'Hall' });

    const forbidden = await rejection(
      operator.command(showCreate, { name: 'X', venueId: venue.id }),
    );
    expect(forbidden).toBeInstanceOf(BeaconError);
    expect(forbidden.code).toBe('FORBIDDEN');
    expect(forbidden.httpStatus).toBe(403);

    const missing = await rejection(
      admin.command(showRename, {
        showId: '00000000-0000-7000-8000-000000000000',
        name: 'Nope',
      }),
    );
    expect(missing.code).toBe('NOT_FOUND');

    const invalid = await rejection(admin.rawCommand('venue.create', { name: '' }));
    expect(invalid.code).toBe('VALIDATION');

    const unknown = await rejection(admin.rawCommand('no.such.command', {}));
    expect(unknown.code).toBe('NOT_FOUND');

    // Show Lock blocks non-UI actors (API tokens) from editing the show.
    await admin.command(showLock, {});
    const { client: apiClient } = await tokenClient(harness, admin, { role: 'admin' });
    const locked = await rejection(apiClient.command(venueCreate, { name: 'Blocked' }));
    expect(locked.code).toBe('SHOW_LOCKED');
    expect((await admin.status()).showLocked).toBe(true);
  });

  it('reports an unreachable server as a network error', async () => {
    const client = new BeaconClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 });
    const error = await rejection(client.health());
    expect(error.code).toBe('INTERNAL');
    expect(isNetworkError(error)).toBe(true);
  });
});

describe('BeaconClient raw bodies', () => {
  it('uploads bytes with the given content type (fixture file import preview)', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin');
    const qxf = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '../../fixtures/test/fixtures/qlcplus/chauvet-corepar-40-usb.qxf',
      ),
    );
    const preview = await admin.request('POST', '/library/import', {
      rawBody: new Blob([new Uint8Array(qxf)]),
      contentType: 'text/xml',
      query: { filename: 'chauvet-corepar-40-usb.qxf' },
      schema: z.object({
        format: z.string(),
        profile: z.object({ manufacturer: z.string(), model: z.string() }),
      }),
    });
    expect(preview.format).toBe('qlcplus');
    expect(preview.profile.manufacturer).toBe('Chauvet');

    // Bytes the server cannot read come back as a normal VALIDATION error, not a transport failure.
    const bad = await rejection(
      admin.request('POST', '/library/import', {
        rawBody: 'not a fixture file',
        query: { filename: 'x.bin' },
      }),
    );
    expect(bad.code).toBe('VALIDATION');
  });
});

describe('BeaconClient workspace and operator helpers', () => {
  it('reads Show Lock, UI settings, DMX values and layouts', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin', 'root');

    expect(await admin.getShowLock()).toEqual({ locked: false, by: null, at: null });
    await admin.command(showLock, {});
    const locked = await admin.getShowLock();
    expect(locked).toMatchObject({ locked: true, by: { displayName: 'root' } });
    expect((await admin.status()).showLock).toEqual(locked);

    expect(await admin.getUiSettings()).toMatchObject({
      'playback.confirmReleaseAll': true,
      'playback.confirmRestoreHouse': false,
    });
    await admin.command(outputSetChannelTest, { universe: 1, channel: 3, value: 99 });
    const values = await admin.getOutputValues(1);
    expect(values.values).toHaveLength(512);
    expect(values.values[2]).toBe(99);

    expect(await admin.listLayouts()).toEqual([]);
    const missing = await rejection(admin.getDefaultLayout());
    expect(missing.code).toBe('NOT_FOUND');
    const saved = await admin.request('POST', '/layouts', {
      body: { name: 'Mine', payload: { a: 1 } },
      schema: z.object({ id: z.string() }),
    });
    expect((await admin.listLayouts()).map((l) => l.id)).toEqual([saved.id]);
  });
});
