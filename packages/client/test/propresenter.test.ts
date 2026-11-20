import { propresenterCreate, propresenterDelete } from '@beacon/core';
import type { ProPresenterEventPayload } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { BeaconSocket } from '../src/index.js';
import { disposeAll, signedInClient, startServer, tokenClient, waitFor } from './harness.js';

const sockets: BeaconSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await disposeAll();
});

describe('ProPresenter client methods and topic', () => {
  it('lists connections and triggers, and delivers typed propresenter events', async () => {
    const harness = await startServer();
    const admin = await signedInClient(harness, 'admin', 'root');
    const { client } = await tokenClient(harness, admin, { role: 'admin' });
    const socket = client.createSocket({ reconnect: { minDelayMs: 20, maxDelayMs: 100 } });
    sockets.push(socket);
    socket.connect();
    await waitFor(() => socket.state === 'open', 5000, 'socket open');

    const created = await admin.command(propresenterCreate, {
      name: 'Main',
      host: '127.0.0.1',
      port: 1,
      enabled: false,
    });
    expect(created).toMatchObject({ name: 'Main', pollFallback: true, fireOnConnect: false });

    const list = await admin.listProPresenter();
    expect(list).toHaveLength(1);
    expect(list[0]?.status).toEqual({ state: 'disabled', lastEventAt: null });
    expect(await admin.proPresenterTriggers()).toEqual([]);

    // The current status of every connection arrives right after subscribing.
    const events: ProPresenterEventPayload[] = [];
    socket.subscribe('propresenter', (event) => events.push(event));
    const initial = await waitFor(() => events[0], 3000, 'initial status');
    expect(initial).toMatchObject({ type: 'status', connectionId: created.id, state: 'disabled' });

    await admin.command(propresenterDelete, { connectionId: created.id });
    expect(await admin.listProPresenter()).toEqual([]);
  });
});
