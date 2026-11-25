import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { showCreate, showOpen, venueCreate } from '@beacon/core';
import { FakeEngine, createServer } from '@beacon/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type * as BaseModule from '@companion-module/base';
import type { FakeInstanceBase } from './fake-base.js';

// Only Companion's base class is replaced; the module talks to a real Beacon server.
vi.mock('@companion-module/base', async (importOriginal) => {
  const actual = await importOriginal<typeof BaseModule>();
  const { FakeInstanceBase: Fake } = await import('./fake-base.js');
  return { ...actual, InstanceBase: Fake };
});

const { default: BeaconInstance } = await import('../src/main.js');
type Instance = InstanceType<typeof BeaconInstance> & FakeInstanceBase;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function waitFor<T>(check: () => T | undefined | false | null, what: string): Promise<T> {
  const deadline = Date.now() + 8000;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface Rig {
  host: string;
  port: number;
  admin: BeaconClient;
  engine: FakeEngine;
  tokenFor(role: 'operator' | 'admin'): Promise<{ secret: string; id: string }>;
}

/** A real server (FakeEngine) with an open show: one cuelist, three cues. */
async function startRig(): Promise<Rig> {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-companion-test-'));
  const engine = new FakeEngine();
  const server = createServer({
    dataDir,
    logLevel: 'silent',
    engine,
    host: '127.0.0.1',
    port: 0,
    ws: { statsIntervalMs: 100, outputIntervalMs: 20 },
  });
  const baseUrl = await server.listen();
  cleanups.push(async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  await server.services.auth.createUser({
    name: 'Admin',
    role: 'admin',
    credential: { kind: 'pin', secret: '4321' },
  });
  const admin = new BeaconClient({ baseUrl });
  await admin.login({ name: 'Admin', pin: '4321' });

  const venue = await admin.command(venueCreate, { name: 'Sanctuary' });
  const show = await admin.command(showCreate, { name: 'Sunday', venueId: venue.id });
  await admin.command(showOpen, { showId: show.id });
  const list = await admin.commandByName('cuelist.create', { name: 'Service', number: 1 });
  for (const name of ['Welcome', 'Worship', 'Message']) {
    await admin.commandByName('cue.create', { cuelistId: list.id, name });
  }

  const url = new URL(baseUrl);
  return {
    host: url.hostname,
    port: Number(url.port),
    admin,
    engine,
    async tokenFor(role) {
      const created = await admin.request('POST', '/tokens', {
        body: { name: `companion-${role}`, role },
        schema: z.object({ token: z.object({ id: z.string() }), secret: z.string() }),
      });
      return { secret: created.secret, id: created.token.id };
    },
  };
}

async function startModule(rig: Rig, token: string): Promise<Instance> {
  const instance = new BeaconInstance({}) as Instance;
  cleanups.push(() => instance.destroy());
  await instance.init(
    { host: rig.host, port: rig.port, tls: false, allowSelfSigned: false },
    true,
    { token },
  );
  return instance;
}

const run = (instance: Instance, id: string, options: Record<string, unknown> = {}) =>
  instance.actionDefs[id]?.callback({ options }, {});
const feedback = (instance: Instance, id: string, options: Record<string, unknown> = {}) =>
  instance.feedbackDefs[id]?.callback({ options }, {});

describe('Companion module against a real Beacon server', () => {
  it('connects with an operator token, runs GO from an action and sees state follow', async () => {
    const rig = await startRig();
    const { secret } = await rig.tokenFor('operator');
    const instance = await startModule(rig, secret);

    await waitFor(() => instance.lastStatus?.status === 'ok', 'status ok');
    expect(instance.lastStatus?.message).toContain('operator');
    await waitFor(() => instance.variableValues['cuelist_1_name'] === 'Service', 'cuelist 1');
    expect(instance.variableValues['show_name']).toBe('Sunday');
    expect(instance.variableValues['cuelist_1_next_cue']).toBe('1');
    expect(instance.variableValues['cuelist_1_next_cue_name']).toBe('Welcome');
    expect(feedback(instance, 'cuelist_active', { cuelist: 1, cue: '' })).toBe(false);
    expect(feedback(instance, 'connected')).toBe(true);

    // The dropdown is filled from the server, and the token's command list is the Operator's.
    const choices = instance.actionDefs['go']?.options[0]?.['choices'] as { id: number }[];
    // (Beacon also creates a house-look cuelist, number 1000, for every new venue.)
    expect(choices.map((c) => c.id)).toContain(1);
    const commandField = instance.actionDefs['run_command']?.options.find(
      (o) => o.id === 'command',
    );
    const commandIds = (commandField?.['choices'] as { id: string }[]).map((c) => c.id);
    expect(commandIds).toContain('cuelist.go');
    expect(commandIds).not.toContain('user.create');

    // GO: cue 1 becomes active, the next cue is known by name.
    await run(instance, 'go', { cuelist: 1 });
    await waitFor(() => instance.variableValues['cuelist_1_active_cue'] === '1', 'active cue 1');
    expect(instance.variableValues['cuelist_1_active_cue_name']).toBe('Welcome');
    expect(instance.variableValues['cuelist_1_next_cue']).toBe('2');
    expect(instance.variableValues['cuelist_1_next_cue_name']).toBe('Worship');
    expect(feedback(instance, 'cuelist_active', { cuelist: 1, cue: '' })).toBe(true);
    expect(feedback(instance, 'cuelist_active', { cuelist: 1, cue: '1' })).toBe(true);
    expect(feedback(instance, 'cuelist_active', { cuelist: 1, cue: '2' })).toBe(false);
    expect(feedback(instance, 'cuelist_has_next', { cuelist: 1 })).toBe(true);

    // Jump, then back.
    await run(instance, 'jump', { cuelist: 1, cue: '3' });
    await waitFor(() => instance.variableValues['cuelist_1_active_cue'] === '3', 'cue 3');
    expect(feedback(instance, 'cuelist_has_next', { cuelist: 1 })).toBe(false);
    await run(instance, 'back', { cuelist: 1 });
    await waitFor(() => instance.variableValues['cuelist_1_active_cue'] === '2', 'cue 2');

    // Pause toggles; the feedback follows the server's state.
    expect(feedback(instance, 'cuelist_paused', { cuelist: 1 })).toBe(false);
    await run(instance, 'pause', { cuelist: 1, state: 'pause' });
    await waitFor(() => feedback(instance, 'cuelist_paused', { cuelist: 1 }) === true, 'paused');
    await run(instance, 'pause', { cuelist: 1, state: 'resume' });
    await waitFor(() => feedback(instance, 'cuelist_paused', { cuelist: 1 }) === false, 'resumed');

    // Masters and blackout come back over the WebSocket.
    await run(instance, 'grand_master_set', { level: 50 });
    await waitFor(() => instance.variableValues['grand_master'] === 50, 'grand master 50');
    await run(instance, 'blackout', { state: 'on' });
    await waitFor(() => instance.variableValues['blackout'] === 'ON', 'blackout on');
    expect(feedback(instance, 'blackout')).toBe(true);
    await run(instance, 'blackout', { state: 'toggle' });
    await waitFor(() => instance.variableValues['blackout'] === 'OFF', 'blackout off');

    await run(instance, 'cuelist_master_set', { cuelist: 1, level: 25 });
    await waitFor(() => instance.variableValues['cuelist_1_master'] === 25, 'master 25');
    await run(instance, 'cuelist_master_adjust', { cuelist: 1, delta: -5 });
    await waitFor(() => instance.variableValues['cuelist_1_master'] === 20, 'master 20');
    expect(feedback(instance, 'cuelist_master_above', { cuelist: 1, percent: 15 })).toBe(true);
    expect(feedback(instance, 'cuelist_master_above', { cuelist: 1, percent: 30 })).toBe(false);

    // Tempo.
    await run(instance, 'set_bpm', { bpm: 140 });
    await waitFor(() => instance.variableValues['bpm'] === 140, 'bpm 140');

    // Release all clears the cuelist.
    await run(instance, 'release_all');
    await waitFor(() => instance.variableValues['cuelist_1_active_cue'] === '', 'released');
    expect(feedback(instance, 'cuelist_active', { cuelist: 1, cue: '' })).toBe(false);
  });

  it('Run command executes a registry command with JSON arguments', async () => {
    const rig = await startRig();
    const { secret } = await rig.tokenFor('operator');
    const instance = await startModule(rig, secret);
    await waitFor(() => instance.lastStatus?.status === 'ok', 'status ok');

    await run(instance, 'run_command', { command: 'master.grand.set', args: '{"level": 0.3}' });
    await waitFor(() => instance.variableValues['grand_master'] === 30, 'grand master 30');
    expect(feedback(instance, 'grand_master_above', { percent: 40 })).toBe(false);
  });

  it('explains a command the token may not run', async () => {
    const rig = await startRig();
    const { secret } = await rig.tokenFor('operator');
    const instance = await startModule(rig, secret);
    await waitFor(() => instance.lastStatus?.status === 'ok', 'status ok');
    await expect(
      Promise.resolve(
        run(instance, 'run_command', {
          command: 'user.create',
          args: '{"name":"x","role":"admin"}',
        }),
      ),
    ).rejects.toThrow(/not allowed to run user\.create/);
  });

  it('reports a rejected token', async () => {
    const rig = await startRig();
    const instance = await startModule(rig, 'bcn_definitely-not-a-real-token');
    await waitFor(() => instance.lastStatus?.status === 'authentication_failure', 'auth failure');
    expect(instance.lastStatus?.message).toContain('Token rejected');
  });

  it('reports an unreachable server, then connects once it is up', async () => {
    const rig = await startRig();
    const { secret } = await rig.tokenFor('operator');
    const instance = new BeaconInstance({}) as Instance;
    cleanups.push(() => instance.destroy());
    // Nothing listens on port 1.
    await instance.init({ host: '127.0.0.1', port: 1, tls: false, allowSelfSigned: false }, true, {
      token: secret,
    });
    await waitFor(() => instance.lastStatus?.status === 'connection_failure', 'unreachable');
    expect(instance.lastStatus?.message).toContain('Cannot reach Beacon at 127.0.0.1:1');

    await instance.configUpdated(
      { host: rig.host, port: rig.port, tls: false, allowSelfSigned: false },
      { token: secret },
    );
    await waitFor(() => instance.lastStatus?.status === 'ok', 'connected');
  });

  it('a revoked token stops the module with an authentication failure', async () => {
    const rig = await startRig();
    const { secret, id } = await rig.tokenFor('operator');
    const instance = await startModule(rig, secret);
    await waitFor(() => instance.lastStatus?.status === 'ok', 'status ok');

    await rig.admin.commandByName('token.revoke', { tokenId: id });
    await waitFor(
      () => instance.lastStatus?.status === 'authentication_failure',
      'authentication failure after revoke',
    );
  });
});
