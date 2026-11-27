import { BeaconClient } from '@beacon/client';
import { z } from 'zod';

/** Shared setup for the M4 specs: a venue with dimmers, a house look and a three-cue service. */

export const BASE = `http://127.0.0.1:${process.env['E2E_PORT'] ?? 18080}`;

const idList = z.array(z.object({ id: z.string(), name: z.string() }));

export const playbackSchema = z.object({
  cuelists: z.array(z.object({ name: z.string(), activeCueNumber: z.string().nullable() })),
});

/** DMX level the house look puts on the dimmers (80 %) and the service cues (100 %). */
export const HOUSE_LEVEL = 204;
export const SERVICE_LEVEL = 255;

export interface ServiceSeed {
  client: BeaconClient;
  fixtureIds: string[];
  cuelistId: string;
}

/**
 * Create a venue with four dimmers (universe 1, addresses 1-4), a first show so the fixtures can
 * be patched, and then the show the service runs: it gets the venue's "House" cuelist with the
 * dimmers at 80 %. Its cuelist "Sunday Morning" has three cues; cues 1 and 2 put the dimmers
 * at full. The service show is left open and Show Lock off.
 */
export async function seedService(baseUrl: string = BASE): Promise<ServiceSeed> {
  const client = new BeaconClient({ baseUrl });
  await client.login({ name: 'Admin', pin: '1234' });
  // An earlier spec may have left Show Lock on: start from a known state.
  await client.rawCommand('show.unlock', {}).catch(() => undefined);

  const venue = (await client.rawCommand('venue.create', { name: 'Service Hall' })) as {
    id: string;
  };
  const rig = (await client.rawCommand('show.create', {
    name: 'Rig Setup',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: rig.id });

  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'Dimmer',
    shortName: 'Dimmer',
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: 'Standard',
        footprint: 1,
        channels: [{ offset: 0, attribute: 'Dimmer' }],
      },
    ],
  };
  await client.rawCommand('profile.add', profile);
  await client.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 4,
    name: 'Dim {n}',
    universe: 1,
    startAddress: 1,
    position: { x: 0, y: 0, z: 4 },
    spacing: { x: 2, y: 0, z: 0 },
  });

  const show = (await client.rawCommand('show.create', {
    name: 'Sunday Morning Show',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const fixtures = await client.request('GET', '/fixtures', { schema: idList });
  const fixtureIds = fixtures.map((fixture) => fixture.id);

  const list = (await client.rawCommand('cuelist.create', { name: 'Sunday Morning' })) as {
    id: string;
  };
  const cues: [string, string, string?][] = [
    ['1', 'Welcome', 'Greeter on stage left'],
    ['2', 'Worship', 'Band plays three songs'],
    ['3', 'Message'],
  ];
  for (const [number, name, notes] of cues) {
    const cue = (await client.rawCommand('cue.create', {
      cuelistId: list.id,
      number,
      name,
      ...(notes ? { notes } : {}),
    })) as { id: string };
    if (number !== '3') {
      await client.rawCommand('cue.update', {
        cueId: cue.id,
        values: Object.fromEntries(
          fixtureIds.map((id) => [id, { Dimmer: { kind: 'raw', value: 1 } }]),
        ),
      });
    }
  }
  return { client, fixtureIds, cuelistId: list.id };
}

/** The 512 DMX values of universe 1 as the server outputs them right now. */
export async function dmx(client: BeaconClient): Promise<number[]> {
  return (await client.getOutputValues(1)).values;
}
