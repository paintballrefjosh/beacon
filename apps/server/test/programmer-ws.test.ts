import type {
  CueEvent,
  CueRecord,
  CuelistRecord,
  FixtureStateEvent,
  PlaybackEvent,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { api, createToken, disposeAll, v1 } from './helpers.js';
import { addFixtures, harness, movingHead, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const raw = (value: number) => ({ kind: 'raw' as const, value });

interface Msg {
  type: string;
  topic?: string;
  id?: string;
  data?: unknown;
}

const sockets: WebSocket[] = [];
afterEach(() => {
  while (sockets.length > 0) sockets.pop()?.terminate();
});

class Client {
  readonly messages: Msg[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => this.messages.push(JSON.parse((data as Buffer).toString()) as Msg));
  }

  static connect(url: string, cookie: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${url.replace('http', 'ws')}/api/v1/ws`, { headers: { cookie } });
      sockets.push(ws);
      const client = new Client(ws);
      ws.once('open', () => resolve(client));
      ws.once('error', reject);
    });
  }

  async subscribe(...topics: string[]): Promise<void> {
    this.ws.send(JSON.stringify({ type: 'subscribe', id: `s${this.messages.length}`, topics }));
    await this.until((m) => m.type === 'result');
  }

  events<T>(topic: string): T[] {
    return this.messages
      .filter((m) => m.type === 'event' && m.topic === topic)
      .map((m) => m.data as T);
  }

  async until(test: (m: Msg) => boolean, timeoutMs = 3000): Promise<Msg> {
    const start = Date.now();
    for (;;) {
      const found = this.messages.find(test);
      if (found) return found;
      if (Date.now() - start > timeoutMs)
        throw new Error(`timed out: ${JSON.stringify(this.messages)}`);
      await sleep(10);
    }
  }
}

async function rig() {
  const h: Harness = await harness({ server: { port: 0 } });
  const fixtures = await addFixtures(h, rgbwPar(), { count: 3, universe: 1, startAddress: 1 }, 1);
  h.server.services.program.ensureFresh();
  const url = await h.server.listen();
  return { h, url, ids: fixtures.map((f): string => f.id) };
}

describe('programmer WebSocket topic', () => {
  it('delivers each actor only their own buffer, with an initial snapshot', async () => {
    const { h, url, ids } = await rig();
    const a = await Client.connect(url, h.admin.cookie);
    const b = await Client.connect(url, h.admin2.cookie);
    await a.subscribe('programmer');
    await b.subscribe('programmer');
    expect(a.events('programmer')).toHaveLength(1);

    await h.ok('selection.set', { fixtureIds: [ids[0]] });
    await h.ok('programmer.setIntensity', { level: 0.5 });
    await a.until((m) => m.topic === 'programmer' && JSON.stringify(m.data).includes('0.5'));
    await sleep(50);
    expect(b.events('programmer')).toHaveLength(1);
    const last = a.events<{ selection: string[]; mode: string }>('programmer').at(-1);
    expect(last).toMatchObject({ selection: [ids[0]], mode: 'live' });
  });
});

describe('playback WebSocket topics', () => {
  it('streams cuelist state with cue numbers and names, and cue events', async () => {
    const { h, url, ids } = await rig();
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Main' });
    await h.ok<CueRecord>('cue.create', {
      cuelistId: list.id,
      name: 'Opening',
      values: { [ids[0] as string]: { Dimmer: raw(1) } },
    });
    h.server.services.program.ensureFresh();
    const c = await Client.connect(url, h.admin.cookie);
    await c.subscribe('playback', 'cue.events');
    const initial = c.events<PlaybackEvent>('playback');
    expect(initial.find((e) => e.cuelistId === list.id)).toMatchObject({ activeCue: null });

    await h.ok('cuelist.go', { cuelistId: list.id });
    await c.until((m) => m.topic === 'playback' && (m.data as PlaybackEvent).activeCue === '1');
    const event = c.events<PlaybackEvent>('playback').find((e) => e.activeCue === '1');
    expect(event).toMatchObject({ cuelistId: list.id, activeCueName: 'Opening', nextCue: null });
    await c.until((m) => m.topic === 'cue.events');
    expect(c.events('cue.events')[0]).toMatchObject({
      kind: 'started',
      cueNumber: '1',
      cueName: 'Opening',
      by: { kind: 'user', id: h.admin.userId, via: 'ui' },
    });

    // An API token finds its own id in the cues it plays, so it can tell them from the others.
    const { secret } = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    const me = await api<{ actor: { id: string } }>(h.server, 'GET', v1('/auth/me'), {
      token: secret,
    });
    const path = v1(`/cuelists/${list.id}/release`);
    expect((await api(h.server, 'POST', path, { token: secret })).status).toBe(200);
    const released = (m: { topic?: string; data?: unknown }) =>
      m.topic === 'cue.events' && (m.data as CueEvent).kind === 'released';
    await c.until(released);
    expect(c.events<CueEvent>('cue.events').at(-1)?.by).toMatchObject({
      id: me.body.actor.id,
      via: 'api',
    });
  });
});

describe('state:fixtures', () => {
  it('sends a full state first, then only changed fixtures, and nothing when idle', async () => {
    const { h, url, ids } = await rig();
    const c = await Client.connect(url, h.admin.cookie);
    await c.subscribe('state:fixtures');
    await c.until((m) => m.topic === 'state:fixtures');
    const first = c.events<FixtureStateEvent>('state:fixtures')[0] as FixtureStateEvent;
    expect(first.full).toBe(true);
    expect(first.fixtures).toHaveLength(3);
    expect(first.programVersion).toBeGreaterThan(0);

    await sleep(150);
    expect(c.events('state:fixtures')).toHaveLength(1);

    await h.ok('selection.set', { fixtureIds: [ids[1]] });
    await h.ok('programmer.setIntensity', { level: 1 });
    await c.until((m) => m.topic === 'state:fixtures' && !(m.data as FixtureStateEvent).full);
    const delta = c.events<FixtureStateEvent>('state:fixtures').find((e) => !e.full);
    expect(delta?.fixtures).toHaveLength(1);
    expect(delta?.fixtures[0]).toMatchObject({ fixtureId: ids[1], intensity: 1 });
  });

  it('sends a full state again when the program changes', async () => {
    const { h, url } = await rig();
    const c = await Client.connect(url, h.admin.cookie);
    await c.subscribe('state:fixtures');
    await c.until((m) => m.topic === 'state:fixtures');
    const version = (c.events<FixtureStateEvent>('state:fixtures')[0] as FixtureStateEvent)
      .programVersion;
    await h.ok('cuelist.create', { name: 'Another' });
    const next = await c.until((m) => {
      const e = m.data as FixtureStateEvent | undefined;
      return m.topic === 'state:fixtures' && e !== undefined && e.programVersion > version;
    });
    expect((next.data as FixtureStateEvent).full).toBe(true);
  });

  it('carries zoom, strobe, shutter, gobo, prism and iris, and omits defaults', async () => {
    const h: Harness = await harness({ server: { port: 0 } });
    const wheel = {
      id: 'gobos',
      name: 'Gobos',
      kind: 'gobo' as const,
      slots: [{ name: 'Open' }, { name: 'Star' }],
    };
    const base = movingHead();
    const mode = base.modes[0] as (typeof base.modes)[number];
    const head = movingHead({
      wheels: [wheel],
      physical: { beamAngleDeg: [10, 40] },
      modes: [
        {
          ...mode,
          channels: [
            { offset: 0, attribute: 'Dimmer', resolution: 8, default: 0 },
            { offset: 1, attribute: 'Zoom', resolution: 8, default: 0 },
            {
              offset: 2,
              attribute: 'Shutter1',
              resolution: 8,
              default: 0,
              capabilities: [
                { id: 'o', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
                {
                  id: 's',
                  name: 'Strobe',
                  kind: 'strobe',
                  dmxFrom: 10,
                  dmxTo: 255,
                  physicalFrom: 1,
                  physicalTo: 25,
                  physicalUnit: 'Hz',
                },
              ],
            },
            {
              offset: 3,
              attribute: 'Gobo1',
              resolution: 8,
              default: 0,
              capabilities: [
                {
                  id: 'g0',
                  name: 'Open',
                  kind: 'open',
                  dmxFrom: 0,
                  dmxTo: 9,
                  wheelId: 'gobos',
                  slotIndex: 0,
                },
                {
                  id: 'g1',
                  name: 'Star',
                  kind: 'slot',
                  dmxFrom: 10,
                  dmxTo: 19,
                  wheelId: 'gobos',
                  slotIndex: 1,
                },
              ],
            },
            {
              offset: 4,
              attribute: 'Prism1',
              resolution: 8,
              default: 0,
              capabilities: [
                { id: 'p0', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
                { id: 'p1', name: '3-facet', kind: 'slot', dmxFrom: 10, dmxTo: 255 },
              ],
            },
          ],
        },
      ],
    });
    const [fixture] = await addFixtures(h, head, { count: 1, universe: 1, startAddress: 1 });
    const id = (fixture as { id: string }).id;
    h.server.services.program.ensureFresh();
    const url = await h.server.listen();
    const c = await Client.connect(url, h.admin.cookie);
    await c.subscribe('state:fixtures');
    await c.until((m) => m.topic === 'state:fixtures');
    const first = c.events<FixtureStateEvent>('state:fixtures')[0] as FixtureStateEvent;
    // Zoom is reported (a Zoom channel exists); everything else is at its default and omitted.
    expect(first.fixtures[0]).toMatchObject({ fixtureId: id, zoom: 0 });
    for (const key of ['strobeHz', 'shutterClosed', 'gobo', 'prism', 'iris']) {
      expect(first.fixtures[0]).not.toHaveProperty(key);
    }

    await h.ok('selection.set', { fixtureIds: [id] });
    await h.ok('programmer.setIntensity', { level: 1 });
    await h.ok('programmer.setAttribute', { fixtureIds: [id], attribute: 'Zoom', value: raw(1) });
    await h.ok('programmer.setAttribute', {
      fixtureIds: [id],
      attribute: 'Shutter1',
      value: raw(255 / 255),
    });
    await h.ok('programmer.setAttribute', {
      fixtureIds: [id],
      attribute: 'Gobo1',
      value: raw(15 / 255),
    });
    await h.ok('programmer.setAttribute', {
      fixtureIds: [id],
      attribute: 'Prism1',
      value: raw(100 / 255),
    });
    const latest = async () => {
      await sleep(120);
      const all = c.events<FixtureStateEvent>('state:fixtures');
      return all.at(-1)?.fixtures.find((f) => f.fixtureId === id);
    };
    for (let i = 0; i < 40; i++) {
      const v = await latest();
      if (v?.zoom === 1 && v.gobo && v.prism) break;
    }
    const visual = await latest();
    expect(visual).toMatchObject({
      zoom: 1,
      strobeHz: 25,
      gobo: { wheelId: 'gobos', slotIndex: 1 },
      prism: true,
    });
    expect(visual).not.toHaveProperty('shutterClosed');
  });

  it('computes nothing while nobody is subscribed', async () => {
    const { h, url } = await rig();
    const engine = h.server.services.engine;
    let reads = 0;
    const original = engine.getSlotValues.bind(engine);
    engine.getSlotValues = () => {
      reads++;
      return original();
    };
    const c = await Client.connect(url, h.admin.cookie);
    await c.subscribe('show.changes');
    await sleep(150);
    expect(reads).toBe(0);
  });
});
