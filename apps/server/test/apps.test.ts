import type {
  AppsEvent,
  CuelistsChangedEvent,
  ConnectedApp,
  CueRecord,
  CuelistRecord,
  MacroRun,
  MacroUse,
  Show,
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
      const topics = ['macros', 'cue.events', 'app.changed', 'cuelists.changed'];
      socket.send(JSON.stringify({ type: 'subscribe', id: 's', topics }));
      await ready;
      return socket;
    };
    const ran = () =>
      heard
        .filter((m) => m.topic === 'macros')
        .map((m) => m.data as MacroRun)
        .map((m) => `${m.cueNumber} ${m.id}`);
    const on = <T>(topic: string) => heard.filter((m) => m.topic === topic).map((m) => m.data as T);
    const inUse = () =>
      api<MacroUse[]>(h.server, 'GET', v1('/apps/me/macros-in-use'), { token: token.secret });
    return { id: token.id, secret: token.secret, run, connect, ran, heard, on, inUse };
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
    expect(slides.on('macros')).toEqual([]);
    expect(slides.on('cue.events')).toEqual([]);
    expect(missed).toEqual([]); // turned off on purpose: nothing to warn about

    // The app offering its macros again does not undo the choice.
    await slides.run('app.announce', { macros: [NEXT] });
    expect(await apps()).toMatchObject([{ direction: 'receive', macros: [NEXT] }]);
  });

  it('tells an app its own direction, on connecting and when it changes', async () => {
    const { app, direction } = await setup();
    const [slides, other] = [await app('Slides'), await app('Other')];
    for (const one of [slides, other]) {
      await one.run('app.announce', { macros: [LOGO] });
      await one.connect();
    }
    await expect.poll(() => slides.on('app.changed')).toEqual([{ direction: 'both' }]);
    await direction(slides.id, 'send');
    await expect
      .poll(() => slides.on('app.changed'))
      .toEqual([{ direction: 'both' }, { direction: 'send' }]);
    expect(other.on('app.changed')).toEqual([{ direction: 'both' }]);
  });

  it('keeps what helps people choose a macro, and only its id and name on a cue', async () => {
    const { h, cue, app, apps } = await setup();
    const verse = {
      id: 'verse',
      name: 'Amazing Grace - Verse 1',
      group: 'Amazing Grace',
      description: 'How sweet the sound',
      image: 'data:image/png;base64,iVBORw0KGgo=',
      available: false,
    };
    const slides = await app('Slides');
    expect((await slides.run('app.announce', { macros: [NEXT, verse] })).status).toBe(200);
    expect((await apps())[0]?.macros).toEqual([NEXT, verse]);
    const made = await cue('1', { macros: [{ app: 'Slides', ...verse }] });
    expect(made.macros).toEqual([{ app: 'Slides', id: verse.id, name: verse.name }]);

    for (const image of [
      'http://slides.local/verse.png',
      'data:image/svg+xml;base64,AAAA',
      `data:image/png;base64,${'A'.repeat(4096)}`,
    ]) {
      const refused = await slides.run('app.announce', { macros: [{ ...LOGO, image }] });
      expect(refused.status).toBe(400);
    }
    expect((await h.get<ConnectedApp[]>('/apps')).body[0]?.macros).toHaveLength(2);
  });

  it("lists the cues of every show that run an app's macros", async () => {
    const { h, list, cue, app } = await setup();
    const slides = await app('Slides');
    expect((await slides.inUse()).body).toEqual([]);
    const one = await cue('1', {
      macros: [
        { app: 'slides', ...LOGO },
        { app: 'Other', ...NEXT },
      ],
    });
    await cue('2');
    const first = h.show.id;
    const second = await h.ok<Show>('show.duplicate', { showId: first, name: 'Next week' });
    const uses = (await slides.inUse()).body;
    expect(uses.map((use) => use.showId).sort()).toEqual([first, second.id].sort());
    expect(uses).toContainEqual({ id: 'logo', showId: first, cuelistId: list.id, cueId: one.id });
    expect((await h.get('/apps/me/macros-in-use')).status).toBe(403); // a person is no app
  });

  it('says when a list of cues is out of date, once per change and not for lights', async () => {
    const { h, list, cue, app, direction, settle } = await setup();
    const one = await cue('1');
    const slides = await app('Slides');
    await slides.run('app.announce', { macros: [LOGO] });
    await direction(slides.id, 'receive'); // it still needs the lists to play cues
    await slides.connect();
    const showId = h.show.id;
    const heard = () => slides.on<CuelistsChangedEvent>('cuelists.changed');
    const next = async (act: () => Promise<unknown>) => {
      slides.heard.length = 0;
      await act();
      await expect.poll(heard).toHaveLength(1);
      await settle();
      expect(heard()).toHaveLength(1);
      return heard()[0];
    };
    const here = { showId, cuelistIds: [list.id] };
    expect(await next(() => cue('2'))).toEqual(here);
    expect(await next(() => h.ok('cue.update', { cueId: one.id, name: 'Verse' }))).toEqual(here);
    expect(await next(() => h.ok('undo'))).toEqual(here);
    expect(
      await next(() =>
        h
          .ok('cue.update', { cueId: one.id, macros: [] })
          .then(() => h.ok('cue.update', { cueId: one.id, macros: [{ app: 'Slides', ...LOGO }] })),
      ),
    ).toEqual(here);
    expect(await next(() => h.ok('cue.delete', { cueIds: [one.id] }))).toEqual(here);
    expect(await next(() => h.ok('cuelist.update', { cuelistId: list.id, name: 'Set' }))).toEqual(
      here,
    );

    slides.heard.length = 0;
    await h.ok('cuelist.update', { cuelistId: list.id, macrosOnDirect: true });
    await settle();
    expect(heard()).toEqual([]);

    const copy = await h.ok<Show>('show.duplicate', { showId, name: 'Next week' });
    expect(await next(() => h.ok('show.open', { showId: copy.id }))).toEqual({
      showId: copy.id,
      cuelistIds: null,
    });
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
