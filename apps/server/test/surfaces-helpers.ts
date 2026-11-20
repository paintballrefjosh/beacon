import type { Binding, CuelistRecord, Surface } from '@beacon/core';
import type { ServerOptions } from '../src/server.js';
import { FakeMidiDriver } from '../src/surfaces/fake-midi-driver.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

export const APC = 'APC mini mk2 Control';

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(
  predicate: () => boolean,
  what: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export interface SurfaceHarness extends Harness {
  driver: FakeMidiDriver;
}

/** A server with a fake MIDI driver (an APC mini mk2 plugged in) and fast surface timers. */
export async function surfaceHarness(
  options: {
    devices?: string[];
    openShow?: boolean;
    manager?: NonNullable<NonNullable<ServerOptions['surfaces']>['manager']>;
  } = {},
): Promise<SurfaceHarness> {
  const driver = new FakeMidiDriver(options.devices ?? [APC]);
  const h = await harness({
    openShow: options.openShow ?? true,
    server: {
      port: 0,
      surfaces: {
        midiDriver: driver,
        manager: {
          feedbackIntervalMs: 5,
          activityIntervalMs: 30,
          learnTimeoutMs: 400,
          ...options.manager,
        },
      },
    },
  });
  return Object.assign(h, { driver });
}

/** Create `count` cuelists numbered 1..count, each with one cue. */
export async function makeCuelists(h: Harness, count = 3): Promise<CuelistRecord[]> {
  const lists: CuelistRecord[] = [];
  for (let n = 1; n <= count; n++) {
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: `List ${n}`, number: n });
    await h.ok('cue.create', { cuelistId: list.id });
    lists.push(list);
  }
  return lists;
}

export async function addApc(h: Harness, extra: Record<string, unknown> = {}): Promise<Surface> {
  return h.ok<Surface>('surface.create', {
    name: 'APC',
    kind: 'midi',
    midi: { inputName: APC, outputName: APC },
    enabled: true,
    ...extra,
  });
}

export async function applyCuelistPlayback(h: Harness, surfaceId: string): Promise<Binding[]> {
  const res = await h.ok<{ bindings: Binding[] }>('binding.applyTemplate', {
    surfaceId,
    templateId: 'akai-apc-mini-mk2',
    presetId: 'cuelist-playback',
  });
  return res.bindings;
}
