import { fixtureProfileSchema, newId } from '@beacon/core';
import type {
  Fixture,
  FixtureModeId,
  FixtureProfile,
  FixtureProfileId,
  Show,
  ShowChangeEvent,
  Venue,
} from '@beacon/core';
import { api, createShow, createUserAndLogin, createVenue, makeServer, v1 } from './helpers.js';
import type { TestServer } from './helpers.js';

/** An RGBW par: a 4-channel mode and an 8-channel mode. */
export function rgbwPar(overrides: Partial<FixtureProfile> = {}): FixtureProfile {
  return fixtureProfileSchema.parse({
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model: 'RGBW Par',
    shortName: 'Par',
    source: 'user',
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: '4ch',
        footprint: 4,
        channels: [
          { offset: 0, attribute: 'ColorAdd_R' },
          { offset: 1, attribute: 'ColorAdd_G' },
          { offset: 2, attribute: 'ColorAdd_B' },
          { offset: 3, attribute: 'ColorAdd_W' },
        ],
      },
      {
        id: newId<FixtureModeId>(),
        name: '8ch',
        footprint: 8,
        channels: [
          { offset: 0, attribute: 'Dimmer' },
          { offset: 1, attribute: 'ColorAdd_R' },
          { offset: 2, attribute: 'ColorAdd_G' },
          { offset: 3, attribute: 'ColorAdd_B' },
          { offset: 4, attribute: 'ColorAdd_W' },
        ],
      },
    ],
    ...overrides,
  });
}

/** A 16-channel moving head with 16-bit pan and tilt. */
export function movingHead(overrides: Partial<FixtureProfile> = {}): FixtureProfile {
  return fixtureProfileSchema.parse({
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model: 'Spot 16',
    shortName: 'Spot',
    source: 'user',
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: '16ch',
        footprint: 16,
        channels: [
          { offset: 0, attribute: 'Pan', resolution: 16 },
          { offset: 2, attribute: 'Tilt', resolution: 16 },
          { offset: 4, attribute: 'Dimmer' },
        ],
      },
    ],
    ...overrides,
  });
}

interface Login {
  cookie: string;
  userId: string;
}

export interface Harness {
  server: TestServer;
  admin: Login;
  admin2: Login;
  programmer: Login;
  operator: Login;
  venue: Venue;
  show: Show;
  events: ShowChangeEvent[];
  /** Mutable test clock (ms); the server reads it. */
  clock: { now: number };
  run<T = unknown>(
    name: string,
    body?: unknown,
    as?: { cookie?: string; token?: string },
  ): Promise<{ status: number; body: T }>;
  /** Run a command (default: as the first admin), expect success, return the output. */
  ok<T = unknown>(name: string, body?: unknown, as?: { cookie?: string }): Promise<T>;
  get<T = unknown>(path: string, cookie?: string): Promise<{ status: number; body: T }>;
  fixtures(): Promise<Fixture[]>;
}

export async function harness(
  options: {
    openShow?: boolean;
    server?: Parameters<typeof makeServer>[0];
    /** Runs before the server is ready (see `makeServer`). */
    prepare?: Parameters<typeof makeServer>[1];
  } = {},
): Promise<Harness> {
  const clock = { now: 1_800_000_000_000 };
  const server = await makeServer({ now: () => clock.now, ...options.server }, options.prepare);
  const admin = await createUserAndLogin(server, 'admin', 'admin-a');
  const admin2 = await createUserAndLogin(server, 'admin', 'admin-b');
  const programmer = await createUserAndLogin(server, 'programmer', 'prog');
  const operator = await createUserAndLogin(server, 'operator', 'op');
  const venue = await createVenue(server, admin.cookie);
  const show = await createShow(server, admin.cookie, venue.id);
  const events: ShowChangeEvent[] = [];
  server.services.bus.subscribe((e) => {
    if (e.topic === 'show.changes') events.push(e.data as ShowChangeEvent);
  });
  const run: Harness['run'] = async (name, body = {}, as = { cookie: admin.cookie }) => {
    const res = await api(server, 'POST', v1(`/commands/${name}`), { body, ...as });
    return { status: res.status, body: res.body as never };
  };
  const h: Harness = {
    server,
    admin,
    admin2,
    programmer,
    operator,
    venue,
    show,
    events,
    clock,
    run,
    async ok(name, body, as) {
      const res = await run(name, body, as ?? { cookie: admin.cookie });
      if (res.status !== 200) throw new Error(`${name} failed: ${JSON.stringify(res.body)}`);
      return res.body as never;
    },
    async get(path, cookie = admin.cookie) {
      const res = await api(server, 'GET', v1(path), { cookie });
      return { status: res.status, body: res.body as never };
    },
    async fixtures() {
      return (await h.get<Fixture[]>('/fixtures')).body;
    },
  };
  if (options.openShow !== false) await h.ok('show.open', { showId: show.id });
  return h;
}

/** Add a profile and fixtures of its mode `modeIndex` (patched when `universe` + `startAddress`). */
export async function addFixtures(
  h: Harness,
  profile: FixtureProfile,
  extra: Record<string, unknown> = {},
  modeIndex = 0,
): Promise<Fixture[]> {
  await h.ok('profile.add', profile);
  const out = await h.ok<{ fixtures: Fixture[] }>('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[modeIndex]?.id,
    ...extra,
  });
  return out.fixtures;
}
