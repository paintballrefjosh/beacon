import type {
  AppsEvent,
  ConnectedApp,
  CueRecord,
  CuelistRecord,
  MacroRun,
  AppDirection,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createContext } from '../src/services.js';
import { api, createToken, disposeAll, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';

const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await disposeAll();
});

const LOGO = { id: 'logo', name: 'Show logo' };
const NEXT = { id: 'next', name: 'Next slide' };

async function setup() {
  const h = await harness({ server: { port: 0 } });
  const url = await h.server.listen();
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Songs', number: 1 });
  const cue = (number: string, body: object = {}) =>
    h.ok<CueRecord>('cue.create', { cuelistId: list.id, number, name: `Cue ${number}`, ...body });

  const app = async (name: string) => {
    const token = await createToken(h.server, h.admin.cookie, { name, role: 'operator' });
    const run = (command: string, body: unknown) =>
      api<ConnectedApp>(h.server, 'POST', v1(`/commands/${command}`), {
        token: token.secret,
        body,
      });
    const heard: { topic: string; data: unknown }[] = [];
    const connect = async () => {
      const socket = new WebSocket(`${url.replace('http', 'ws')}/api/v1/ws`, {
        headers: { authorization: `Bearer ${token.secret}` },
      });
      sockets.push(socket);
      await new Promise((resolve) => socket.once('open', resolve));
      const ready = new Promise<void>((resolve) => {
        socket.on('message', (raw) => {
          const message = JSON.parse((raw as Buffer).toString()) as {
            type: string;
            topic: string;
            data: unknown;
          };
          if (message.type === 'event') heard.push(message);
          else resolve();
        });
      });
      const topics = ['macros', 'cue.events'];
      socket.send(JSON.stringify({ type: 'subscribe', id: 's', topics }));
      await ready;
      return socket;
    };
    const ran = () =>
      heard
        .filter((m) => m.topic === 'macros')
        .map((m) => m.data as MacroRun)
        .map((m) => `${m.cueNumber} ${m.id}`);
    return { id: token.id, run, connect, ran, heard };
  };

  const missed: AppsEvent[] = [];
  h.server.services.bus.subscribe((event) => {
    const data = event.data as AppsEvent;
    if (event.topic === 'apps' && data.type === 'missed') missed.push(data);
  });
  const apps = async () => (await h.get<ConnectedApp[]>('/apps')).body;
  /** Long enough for an event to arrive, to see that none does. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
  const direction = (appId: string, value: AppDirection) =>
    h.ok('app.setDirection', { appId, direction: value });
  return { h, list, cue, app, missed, apps, settle, direction };
}

describe('connected apps', () => {
  it('lists what an app offers, its connection, and drops it with its token', async () => {
    const { h, app, apps } = await setup();
    expect(await apps()).toEqual([]);
    const slides = await app('Slides');
    await h.ok('show.lock');
    const offered = await slides.run('app.announce', { macros: [LOGO, NEXT, LOGO] });
    expect(offered.status).toBe(200); // also under Show Lock: the app may reconnect mid-service
    await h.ok('show.unlock');
    expect(await apps()).toMatchObject([
      { id: slides.id, name: 'Slides', direction: 'both', connected: false, macros: [LOGO, NEXT] },
    ]);
    const socket = await slides.connect();
    expect((await apps())[0]?.connected).toBe(true);
    socket.close();
    await expect.poll(async () => (await apps())[0]?.connected).toBe(false);

    expect((await h.run('app.announce', { macros: [] })).status).toBe(403); // a person is no app
    expect(
      (await slides.run('app.setDirection', { appId: slides.id, direction: 'both' })).status,
    ).toBe(403);
    await h.ok('token.revoke', { tokenId: slides.id });
    expect(await apps()).toEqual([]);
  });

  it('runs macros on GO and follows, and on Back and direct starts only when the cuelist says so', async () => {
    const { h, list, cue, app, settle } = await setup();
    const macros = [{ app: 'slides', ...LOGO }]; // the name matches whatever its case
    const one = await cue('1', { macros });
    await cue('2');
    await cue('3', { macros, trigger: { kind: 'follow', waitSec: 0 } });
    const slides = await app('Slides');
    await slides.run('app.announce', { macros: [LOGO] });
    await slides.connect();
    const other = await app('Other');
    await other.run('app.announce', { macros: [LOGO] });
    await other.connect();

    await h.ok('cuelist.go', { cuelistId: list.id });
    await expect.poll(slides.ran).toEqual(['1 logo']);
    expect(slides.heard.find((m) => m.topic === 'macros')?.data).toMatchObject({
      ...LOGO,
      cueId: one.id,
      cueName: 'Cue 1',
    });
    await h.ok('cuelist.go', { cuelistId: list.id }); // 2, then 3 follows
    await expect.poll(slides.ran).toEqual(['1 logo', '3 logo']);

    await h.ok('cuelist.jump', { cuelistId: list.id, cueId: one.id });
    await h.ok('cuelist.go', { cuelistId: list.id }); // 2, then 3
    await h.ok('cuelist.jump', { cuelistId: list.id, cueNumber: '2' }); // 2, then 3 follows
    await h.ok('cuelist.release', { cuelistId: list.id });
    await expect.poll(slides.ran).toEqual(['1 logo', '3 logo', '3 logo', '3 logo']);

    await h.ok('cuelist.update', { cuelistId: list.id, macrosOnDirect: true });
    await h.ok('cuelist.jump', { cuelistId: list.id, cueId: one.id });
    await expect.poll(() => slides.ran().slice(4)).toEqual(['1 logo']);
    await settle();
    expect(other.ran()).toEqual([]);
  });

  it('runs macros on Back when the cuelist says so', async () => {
    const { h, list, cue, app, settle } = await setup();
    await cue('1', { macros: [{ app: 'Slides', ...LOGO }] });
    await cue('2');
    const slides = await app('Slides');
    await slides.connect();
    await slides.run('app.announce', { macros: [LOGO] });
    for (const command of ['go', 'go', 'back']) {
      await h.ok(`cuelist.${command}`, { cuelistId: list.id });
    }
    await settle();
    expect(slides.ran()).toEqual(['1 logo']);
    await h.ok('cuelist.update', { cuelistId: list.id, macrosOnDirect: true });
    for (const command of ['go', 'back']) {
      await h.ok(`cuelist.${command}`, { cuelistId: list.id });
    }
    await expect.poll(slides.ran).toEqual(['1 logo', '1 logo']);
  });

  it('runs macros when timecode reaches a cue', async () => {
    const { h, cue, app } = await setup();
    const one = await cue('1', { macros: [{ app: 'Slides', ...LOGO }] });
    const slides = await app('Slides');
    await slides.run('app.announce', { macros: [LOGO] });
    await slides.connect();
    const { services } = h.server;
    const timecode = {
      kind: 'surface',
      id: 'timecode:internal',
      displayName: 'Timecode',
      role: null,
      permissions: ['show.view', 'playback.run'],
      via: 'surface',
    } as const;
    const input = { cuelistId: one.cuelistId, cueId: one.id };
    await h.server.registry.execute('cuelist.jump', input, createContext(services, timecode));
    await expect.poll(slides.ran).toEqual(['1 logo']);
  });

  it('does not ask the app that played the cue', async () => {
    const { list, cue, app, missed, settle } = await setup();
    await cue('1', { macros: [{ app: 'Slides', ...LOGO }] });
    const slides = await app('Slides');
    await slides.run('app.announce', { macros: [LOGO] });
    await slides.connect();
    expect((await slides.run('cuelist.go', { cuelistId: list.id })).status).toBe(200);
    await settle();
    expect(slides.ran()).toEqual([]);
    expect(missed).toEqual([]);
  });

  it('says which macros did not run because the app is away', async () => {
    const { h, list, cue, app, missed } = await setup();
    const macros = [LOGO, NEXT].map((macro) => ({ app: 'Slides', ...macro }));
    await cue('1', { macros });
    await (await app('Slides')).run('app.announce', { macros: [LOGO, NEXT] });
    await h.ok('cuelist.go', { cuelistId: list.id });
    await expect
      .poll(() => missed)
      .toEqual([
        {
          type: 'missed',
          app: 'Slides',
          macros: ['Show logo', 'Next slide'],
          cueNumber: '1',
          cueName: 'Cue 1',
        },
      ]);
  });

  it('keeps to the direction set in Beacon', async () => {
    const { h, list, cue, app, apps, missed, settle, direction } = await setup();
    await cue('1', { macros: [{ app: 'Slides', ...LOGO }] });
    await cue('2');
    const slides = await app('Slides');
    await slides.run('app.announce', { macros: [LOGO] });
    await slides.connect();

    await direction(slides.id, 'send');
    const refused = await slides.run('cuelist.go', { cuelistId: list.id });
    expect(refused.status).toBe(403);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await expect.poll(slides.ran).toEqual(['1 logo']);
    await h.ok('cuelist.release', { cuelistId: list.id });
    await settle();

    await direction(slides.id, 'receive');
    slides.heard.length = 0;
    await h.ok('cuelist.go', { cuelistId: list.id });
    expect((await slides.run('cuelist.go', { cuelistId: list.id })).status).toBe(200);
    await settle();
    expect(slides.heard).toEqual([]); // no macros and no cue events
    expect(missed).toEqual([]); // turned off on purpose: nothing to warn about

    // The app offering its macros again does not undo the choice.
    await slides.run('app.announce', { macros: [NEXT] });
    expect(await apps()).toMatchObject([{ direction: 'receive', macros: [NEXT] }]);
  });

  it('stores macros on a cue and takes them off again', async () => {
    const { h, cue } = await setup();
    const made = await cue('1', { macros: [{ app: 'Slides', ...LOGO }] });
    expect(made.macros).toHaveLength(1);
    const cleared = await h.ok<CueRecord>('cue.update', { cueId: made.id, macros: [] });
    expect(cleared.macros).toBeUndefined();
    await h.ok('undo');
    const cues = (await h.get<CueRecord[]>('/cuelists/1/cues')).body;
    expect(cues[0]?.macros).toHaveLength(1);
  });
});
