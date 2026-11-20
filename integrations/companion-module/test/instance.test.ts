import { BeaconError } from '@beacon/core';
import type * as BaseModule from '@companion-module/base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeInstanceBase } from './fake-base.js';
import { FakeApi, cuelist, flush, networkFailure, playbackState, unauthorized } from './fakes.js';

const holder = vi.hoisted((): { api: unknown } => ({ api: null }));

vi.mock('@companion-module/base', async (importOriginal) => {
  const actual = await importOriginal<typeof BaseModule>();
  const { FakeInstanceBase: Fake } = await import('./fake-base.js');
  return { ...actual, InstanceBase: Fake };
});
vi.mock('../src/api.js', () => ({ createBeaconApi: () => holder.api }));

const { default: BeaconInstance, UpgradeScripts } = await import('../src/main.js');

type Instance = InstanceType<typeof BeaconInstance> & FakeInstanceBase;

const CONFIG = { host: '10.0.0.5', port: 8080, tls: false, allowSelfSigned: false };
const SECRETS = { token: 'bcn_secret' };

let api: FakeApi;
let instance: Instance;

beforeEach(() => {
  api = new FakeApi();
  holder.api = api;
  instance = new BeaconInstance({}) as Instance;
});

afterEach(async () => {
  await instance.destroy();
  vi.useRealTimers();
});

async function start(): Promise<void> {
  await instance.init(CONFIG, true, SECRETS);
  await flush();
  api.socket.setState('open');
  await flush();
}

function action(id: string, options: Record<string, unknown> = {}): unknown {
  const def = instance.actionDefs[id];
  if (!def) throw new Error(`no action ${id}`);
  return def.callback({ options }, {});
}

function feedback(id: string, options: Record<string, unknown> = {}): unknown {
  const def = instance.feedbackDefs[id];
  if (!def) throw new Error(`no feedback ${id}`);
  return def.callback({ options }, {});
}

describe('lifecycle and config', () => {
  it('exposes config fields with a secret token and no upgrade scripts', () => {
    const fields = instance.getConfigFields();
    expect(fields.map((f) => f.id)).toEqual([
      'intro',
      'host',
      'port',
      'tls',
      'allowSelfSigned',
      'token',
    ]);
    expect(fields.find((f) => f.id === 'token')?.type).toBe('secret-text');
    expect(fields.find((f) => f.id === 'port')).toMatchObject({ default: 8080 });
    expect(UpgradeScripts).toEqual([]);
  });

  it('connects: Connecting, then Ok with the actor and host in the message', async () => {
    await start();
    expect(instance.statuses[0]?.status).toBe('connecting');
    expect(instance.lastStatus?.status).toBe('ok');
    expect(instance.lastStatus?.message).toContain('10.0.0.5:8080');
    expect(instance.lastStatus?.message).toContain('Companion (operator)');
    expect(api.socket.connected).toBe(true);
    expect(instance.variableValues['server_status']).toBe('Connected');
    expect(instance.variableValues['show_name']).toBe('Sunday Service');
  });

  it('reports BadConfig (but still defines actions) when the token is missing', async () => {
    await instance.init(CONFIG, true, { token: '' });
    expect(instance.lastStatus?.status).toBe('bad_config');
    expect(instance.lastStatus?.message).toContain('API token');
    expect(Object.keys(instance.actionDefs)).toContain('go');
    expect(api.sockets).toHaveLength(0);
  });

  it('reports a rejected token', async () => {
    api.meError = unauthorized();
    await instance.init(CONFIG, true, SECRETS);
    await flush();
    expect(instance.lastStatus?.status).toBe('authentication_failure');
    expect(instance.lastStatus?.message).toContain('Token rejected');
    expect(instance.variableValues['server_status']).toBe('Token rejected');
  });

  it('reports an unreachable server and retries until it appears', async () => {
    vi.useFakeTimers();
    api.meError = networkFailure();
    await instance.init(CONFIG, true, SECRETS);
    await vi.advanceTimersByTimeAsync(0);
    expect(instance.lastStatus?.status).toBe('connection_failure');
    expect(instance.lastStatus?.message).toContain('Cannot reach Beacon at 10.0.0.5:8080');

    api.meError = null;
    await vi.advanceTimersByTimeAsync(1500);
    expect(instance.lastStatus?.status).toBe('ok');
  });

  it('configUpdated replaces the connection and destroy stops it', async () => {
    await start();
    const first = api.socket;
    await instance.configUpdated({ ...CONFIG, host: '10.0.0.9' }, SECRETS);
    await flush();
    expect(first.closed).toBe(true);
    expect(api.sockets).toHaveLength(2);
    await instance.destroy();
    expect(api.socket.closed).toBe(true);
  });

  it('mentions Show Lock in the status', async () => {
    api.statusResult = {
      ...api.statusResult,
      showLocked: true,
      showLock: {
        locked: true,
        by: { kind: 'user', id: 'u1', displayName: 'Sarah', via: 'ui' },
        at: '2026-01-01T00:00:00Z',
      } as never,
    };
    await start();
    expect(instance.lastStatus?.message).toContain('Show Lock is on (by Sarah)');
    expect(instance.variableValues['show_locked']).toBe('ON');
    expect(instance.variableValues['show_locked_by']).toBe('Sarah');
  });
});

describe('actions send the right commands', () => {
  beforeEach(async () => {
    api.playbackResult = playbackState({
      cuelists: [cuelist(1, { master: 0.5 }), cuelist(2)],
    });
    await start();
  });

  it('GO / Back / Release resolve the cuelist number to its id', async () => {
    await action('go', { cuelist: 2 });
    await action('back', { cuelist: '1' });
    await action('release', { cuelist: 2 });
    // The socket is open, so commands go over it.
    expect(api.socket.commands).toEqual([
      { name: 'cuelist.go', input: { cuelistId: 'cl-2' } },
      { name: 'cuelist.back', input: { cuelistId: 'cl-1' } },
      { name: 'cuelist.release', input: { cuelistId: 'cl-2' } },
    ]);
  });

  it('falls back to REST when the socket is not open', async () => {
    api.socket.setState('reconnecting');
    await action('go', { cuelist: 1 });
    expect(api.runs).toEqual([{ name: 'cuelist.go', input: { cuelistId: 'cl-1' } }]);
  });

  it('jumps to a cue number', async () => {
    await action('jump', { cuelist: 1, cue: ' 5.5 ' });
    expect(api.socket.commands[0]).toEqual({
      name: 'cuelist.jump',
      input: { cuelistId: 'cl-1', cueNumber: '5.5' },
    });
  });

  it('sets and adjusts masters (percent to 0..1, clamped)', async () => {
    await action('cuelist_master_set', { cuelist: 2, level: 40 });
    await action('cuelist_master_adjust', { cuelist: 1, delta: 5 }); // 0.5 -> 0.55
    await action('cuelist_master_adjust', { cuelist: 1, delta: 100 }); // clamps to 1
    await action('grand_master_set', { level: 80 });
    await action('grand_master_adjust', { delta: -30 }); // 0.8 -> 0.5
    expect(api.socket.commands.map((c) => [c.name, c.input])).toEqual([
      ['cuelist.setMaster', { cuelistId: 'cl-2', level: 0.4 }],
      ['cuelist.setMaster', { cuelistId: 'cl-1', level: 0.55 }],
      ['cuelist.setMaster', { cuelistId: 'cl-1', level: 1 }],
      ['master.grand.set', { level: 0.8 }],
      ['master.grand.set', { level: 0.5 }],
    ]);
    expect(instance.variableValues['cuelist_1_master']).toBe(100);
    expect(instance.variableValues['grand_master']).toBe(50);
  });

  it('blackout toggles, or sets on/off explicitly', async () => {
    await action('blackout', { state: 'toggle' });
    await action('blackout', { state: 'on' });
    await action('blackout', { state: 'off' });
    expect(api.socket.commands.map((c) => c.input)).toEqual([{}, { on: true }, { on: false }]);
  });

  it('release all, house look, tap tempo and set BPM', async () => {
    await action('release_all');
    await action('restore_house_look');
    await action('tap_tempo');
    await action('set_bpm', { bpm: 128 });
    expect(api.socket.commands.map((c) => [c.name, c.input])).toEqual([
      ['cuelist.releaseAll', {}],
      ['playback.restoreHouseLook', {}],
      ['tempo.tap', {}],
      ['tempo.set', { bpm: 128 }],
    ]);
  });

  it('Run command passes parsed JSON, and rejects bad JSON before sending', async () => {
    await action('run_command', { command: 'cuelist.go', args: '{"cuelistId": "x"}' });
    await action('run_command', { command: 'cuelist.releaseAll', args: '' });
    expect(api.socket.commands.map((c) => [c.name, c.input])).toEqual([
      ['cuelist.go', { cuelistId: 'x' }],
      ['cuelist.releaseAll', {}],
    ]);
    await expect(
      Promise.resolve(action('run_command', { command: 'cuelist.go', args: '{oops' })),
    ).rejects.toThrow('valid JSON');
    expect(api.socket.commands).toHaveLength(2);
  });

  it('Run command only lists commands the token may run', () => {
    const field = instance.actionDefs['run_command']?.options.find((o) => o.id === 'command');
    const ids = (field?.['choices'] as { id: string }[]).map((c) => c.id);
    expect(ids).toEqual(['cuelist.go', 'cuelist.releaseAll']);
    const go = (field?.['choices'] as { id: string; label: string }[])[0];
    expect(go?.label).toContain('{cuelistId}');
  });

  it('cuelist dropdowns are filled from the server', () => {
    const field = instance.actionDefs['go']?.options[0];
    expect(field?.['choices']).toEqual([
      { id: 1, label: '1: List 1' },
      { id: 2, label: '2: List 2' },
    ]);
  });

  it('explains an unknown cuelist and Show Lock refusals', async () => {
    await expect(Promise.resolve(action('go', { cuelist: 9 }))).rejects.toThrow(
      'Cuelist 9 does not exist',
    );
    api.socket.failCommand = new BeaconError('SHOW_LOCKED', 'locked');
    await expect(Promise.resolve(action('go', { cuelist: 1 }))).rejects.toThrow(
      'Show Lock is on in Beacon',
    );
    expect(instance.logs.some((l) => l.level === 'warn' && l.message.includes('Show Lock'))).toBe(
      true,
    );
  });

  it('reverts the optimistic master when the command fails', async () => {
    api.socket.failCommand = new BeaconError('FORBIDDEN', 'no');
    await expect(
      Promise.resolve(action('cuelist_master_set', { cuelist: 1, level: 10 })),
    ).rejects.toThrow('not allowed');
    expect(instance.variableValues['cuelist_1_master']).toBe(50);
  });
});

describe('feedbacks and variables follow WebSocket events', () => {
  beforeEach(async () => {
    api.cueNameResult = new Map([
      [
        'cl-1',
        new Map([
          ['1', 'Intro'],
          ['2', 'Worship'],
        ]),
      ],
    ]);
    api.playbackResult = playbackState({
      cuelists: [cuelist(1, { nextCueNumber: '1' }), cuelist(2)],
    });
    await start();
  });

  it('starts with variables for the show and next-cue names', () => {
    expect(instance.variableValues['cuelist_1_name']).toBe('List 1');
    expect(instance.variableValues['cuelist_1_next_cue']).toBe('1');
    expect(instance.variableValues['cuelist_1_next_cue_name']).toBe('Intro');
    expect(instance.variableValues['cuelist_5_name']).toBe('');
    expect(instance.variableValues['grand_master']).toBe(100);
    expect(instance.variableValues['blackout']).toBe('OFF');
    expect(instance.variableValues['bpm']).toBe(120);
    expect(instance.variableDefs['cuelist_8_active_cue_name']).toBeDefined();
  });

  it('cuelist playback events update variables and cuelist feedbacks', () => {
    const before = instance.checked.length;
    api.socket.emit('playback', {
      cuelistId: 'cl-1',
      activeCue: '1',
      activeCueName: 'Intro',
      nextCue: '2',
      progress: 0.4,
      master: 0.75,
      releasing: false,
      programVersion: 1,
    });
    expect(instance.variableValues['cuelist_1_active_cue']).toBe('1');
    expect(instance.variableValues['cuelist_1_active_cue_name']).toBe('Intro');
    expect(instance.variableValues['cuelist_1_next_cue_name']).toBe('Worship');
    expect(instance.variableValues['cuelist_1_master']).toBe(75);
    expect(instance.checked.length).toBeGreaterThan(before);
    expect(instance.checked.at(-1)).toContain('cuelist_active');

    // Running (fading) while progress < 1, active throughout.
    expect(feedback('cuelist_active', { cuelist: 1, cue: '' })).toBe(true);
    expect(feedback('cuelist_active', { cuelist: 1, cue: '1' })).toBe(true);
    expect(feedback('cuelist_active', { cuelist: 1, cue: '2' })).toBe(false);
    expect(feedback('cuelist_active', { cuelist: 2, cue: '' })).toBe(false);
    expect(feedback('cuelist_running', { cuelist: 1 })).toBe(true);
    expect(feedback('cuelist_has_next', { cuelist: 1 })).toBe(true);
    expect(feedback('cuelist_has_next', { cuelist: 2 })).toBe(false);
    expect(feedback('cuelist_master_above', { cuelist: 1, percent: 70 })).toBe(true);
    expect(feedback('cuelist_master_above', { cuelist: 1, percent: 80 })).toBe(false);

    api.socket.emit('playback', {
      cuelistId: 'cl-1',
      activeCue: '1',
      activeCueName: 'Intro',
      nextCue: '2',
      progress: 1,
    });
    expect(feedback('cuelist_running', { cuelist: 1 })).toBe(false);
    expect(
      feedback('cuelist_status', {
        cuelist: 1,
        activeColor: '#0f0',
        runningColor: '#fa0',
        textColor: '#fff',
      }),
    ).toEqual({ bgcolor: '#0f0', color: '#fff' });
  });

  it('a released cuelist is neither active nor has a stale name', () => {
    api.socket.emit('playback', {
      cuelistId: 'cl-1',
      activeCue: '1',
      progress: 1,
      activeCueName: 'Intro',
    });
    api.socket.emit('playback', { cuelistId: 'cl-1', activeCue: null, progress: 1 });
    expect(instance.variableValues['cuelist_1_active_cue']).toBe('');
    expect(instance.variableValues['cuelist_1_active_cue_name']).toBe('');
    expect(feedback('cuelist_active', { cuelist: 1, cue: '' })).toBe(false);
  });

  it('masters and blackout events', () => {
    api.socket.emit('masters', { type: 'masters', grandMaster: 0.25, blackout: true });
    expect(instance.variableValues['grand_master']).toBe(25);
    expect(instance.variableValues['blackout']).toBe('ON');
    expect(feedback('blackout')).toBe(true);
    expect(feedback('grand_master_above', { percent: 30 })).toBe(false);
    expect(feedback('grand_master_above', { percent: 20 })).toBe(true);
    expect(instance.checked.at(-1)).toEqual(['grand_master_above', 'blackout']);
  });

  it('tempo events update BPM; beat feedback refreshes only once in use', () => {
    api.socket.emit('tempo', { type: 'tempo', tempo: { bpm: 90, beatPhase: 0.5 } });
    expect(instance.variableValues['bpm']).toBe(90);
    expect(instance.checked.some((c) => c.includes('beat'))).toBe(false);

    expect(feedback('beat', { window: 30 })).toBe(false); // phase 0.5, window 30%: marks it in use
    api.socket.emit('tempo', { type: 'tempo', tempo: { bpm: 90, beatPhase: 0.1 } });
    expect(instance.checked.at(-1)).toEqual(['beat']);
    expect(feedback('beat', { window: 30 })).toBe(true);
  });

  it('sends only the variables that changed', () => {
    const before = instance.variableUpdates.length;
    api.socket.emit('masters', { type: 'masters', grandMaster: 1, blackout: false });
    api.socket.emit('tempo', { type: 'tempo', tempo: { bpm: 120, beatPhase: 0.3 } });
    expect(instance.variableUpdates.length).toBe(before);
  });

  it('a feedback for a cuelist that does not exist is simply false', () => {
    expect(feedback('cuelist_active', { cuelist: 99, cue: '' })).toBe(false);
    expect(feedback('cuelist_running', { cuelist: 'abc' })).toBe(false);
  });

  it('connection feedback follows the connection', () => {
    expect(feedback('connected')).toBe(true);
    api.socket.setState('reconnecting');
    expect(feedback('connected')).toBe(false);
    expect(instance.lastStatus?.status).toBe('disconnected');
    expect(instance.variableValues['server_status']).toBe('Disconnected');
    expect(instance.checkAllCount).toBeGreaterThan(0);
  });
});

describe('reconnect and resync', () => {
  it('reloads everything from REST when the socket comes back', async () => {
    await start();
    expect(instance.variableValues['cuelist_1_active_cue']).toBe('');

    api.socket.setState('reconnecting');
    expect(instance.lastStatus?.status).toBe('disconnected');

    // While offline, cuelist 1 went to cue 3 and the Grand Master dropped.
    api.playbackResult = playbackState({
      grandMaster: 0.6,
      cuelists: [cuelist(1, { activeCueNumber: '3', activeCueName: 'Message' }), cuelist(2)],
    });
    api.socket.setState('open');
    await flush();
    expect(instance.variableValues['cuelist_1_active_cue']).toBe('3');
    expect(instance.variableValues['cuelist_1_active_cue_name']).toBe('Message');
    expect(instance.variableValues['grand_master']).toBe(60);
    expect(instance.lastStatus?.status).toBe('ok');
    expect(instance.variableValues['server_status']).toBe('Connected');
  });

  it('a revoked token (4401) stops reconnecting and says so', async () => {
    await start();
    api.socket.fire('unauthorized');
    expect(instance.lastStatus?.status).toBe('authentication_failure');
    expect(instance.lastStatus?.message).toContain('Token rejected');
    expect(api.socket.closed).toBe(true);
  });

  it('resyncs when an event names an unknown cuelist or a new program', async () => {
    vi.useFakeTimers();
    await instance.init(CONFIG, true, SECRETS);
    await vi.advanceTimersByTimeAsync(0);
    api.socket.setState('open');
    const calls = api.playbackCalls;

    api.playbackResult = playbackState({
      programVersion: 2,
      cuelists: [cuelist(1), cuelist(2), cuelist(3, { name: 'New' })],
    });
    api.socket.emit('playback', { cuelistId: 'cl-3', activeCue: '1', progress: 1 });
    await vi.advanceTimersByTimeAsync(400);
    expect(api.playbackCalls).toBe(calls + 1);
    expect(instance.variableValues['cuelist_3_name']).toBe('New');
    // The cuelist dropdown now lists it.
    const choices = instance.actionDefs['go']?.options[0]?.['choices'] as { id: number }[];
    expect(choices.map((c) => c.id)).toEqual([1, 2, 3]);

    // A cuelist event from another program version also triggers a reload.
    api.socket.emit('playback', {
      cuelistId: 'cl-1',
      activeCue: null,
      progress: 1,
      programVersion: 3,
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(api.playbackCalls).toBe(calls + 2);
  });

  it('resyncs on show changes', async () => {
    vi.useFakeTimers();
    await instance.init(CONFIG, true, SECRETS);
    await vi.advanceTimersByTimeAsync(0);
    const calls = api.playbackCalls;
    api.socket.emit('show.changes', { entity: 'fixture', op: 'update', ids: ['f'], patch: [] });
    await vi.advanceTimersByTimeAsync(400);
    expect(api.playbackCalls).toBe(calls);
    api.socket.emit('show.changes', { entity: 'cuelist', op: 'update', ids: ['cl-1'], patch: [] });
    api.socket.emit('show.changes', { entity: 'cue', op: 'create', ids: ['c'], patch: [] });
    await vi.advanceTimersByTimeAsync(400);
    expect(api.playbackCalls).toBe(calls + 1);
  });
});

describe('presets', () => {
  it('defines GO/Back/Release for cuelists 1-8 plus blackout, tap, release all and house look', async () => {
    await instance.init(CONFIG, true, SECRETS);
    const ids = Object.keys(instance.presetDefs);
    for (let n = 1; n <= 8; n++) {
      expect(ids).toContain(`cuelist_${String(n)}_go`);
      expect(ids).toContain(`cuelist_${String(n)}_back`);
      expect(ids).toContain(`cuelist_${String(n)}_release`);
    }
    expect(ids).toEqual(
      expect.arrayContaining(['blackout', 'tap_tempo', 'release_all', 'house_look']),
    );

    const go = instance.presetDefs['cuelist_3_go'] as {
      style: { text: string };
      steps: { down: unknown[] }[];
      feedbacks: { feedbackId: string; style: { bgcolor: string } }[];
    };
    expect(go.style.text).toContain('$(beacon:cuelist_3_active_cue_name)');
    expect(go.steps[0]?.down).toEqual([{ actionId: 'go', options: { cuelist: 3 } }]);
    expect(go.feedbacks.map((f) => f.feedbackId)).toEqual(['cuelist_active', 'cuelist_running']);
    const blackout = instance.presetDefs['blackout'] as {
      feedbacks: { style: { bgcolor: string } }[];
    };
    expect(blackout.feedbacks[0]?.style.bgcolor).toBe('#d32f2f');

    // Every preset is reachable from the structure, and refers to defined actions/feedbacks.
    const grouped = (instance.presetStructure as { definitions: { presets: string[] }[] }[])
      .flatMap((s) => s.definitions.flatMap((d) => d.presets))
      .sort();
    expect(grouped).toEqual(ids.sort());
    for (const preset of Object.values(instance.presetDefs) as {
      steps: { down: { actionId: string }[] }[];
      feedbacks: { feedbackId: string }[];
    }[]) {
      for (const step of preset.steps) {
        for (const a of step.down) expect(instance.actionDefs[a.actionId]).toBeDefined();
      }
      for (const f of preset.feedbacks) expect(instance.feedbackDefs[f.feedbackId]).toBeDefined();
    }
  });
});
