import { BeaconError } from '@beacon/core';
import type { Actor } from '@beacon/core';
import { hasPermission } from '@beacon/core';
import { readRoomObjects } from '../catalog/room.js';
import { openProgramReader } from '../commands/program-support.js';
import { openRigReader } from '../commands/rig-support.js';
import type { Services } from '../services.js';
import { loadRig } from './rig.js';
import { fixtureData } from './tools-read.js';

// MCP resources (SPEC §11.3): read-only JSON documents an AI client can load as context. They
// need `show.view`, like the REST reads they mirror.

export const RESOURCE_MIME = 'application/json';

export interface ResourceInfo {
  uri: string;
  name: string;
  title: string;
  description: string;
  mimeType: string;
}

const STATIC: readonly ResourceInfo[] = [
  {
    uri: 'beacon://show',
    name: 'show',
    title: 'Open show',
    description:
      'The open show: its name, venue, whether Show Lock is on, and how many cuelists and cues wait for review.',
    mimeType: RESOURCE_MIME,
  },
  {
    uri: 'beacon://venue',
    name: 'venue',
    title: 'Venue',
    description:
      'The venue of the open show: name, notes, stage size (metres) and house look. Coordinates: origin downstage centre, +x is stage left (audience right), +y is upstage.',
    mimeType: RESOURCE_MIME,
  },
  {
    uri: 'beacon://presets',
    name: 'presets',
    title: 'Presets',
    description: 'Every preset (palette) of the venue and show: name, category, number and values.',
    mimeType: RESOURCE_MIME,
  },
  {
    uri: 'beacon://limits',
    name: 'limits',
    title: 'Limits',
    description:
      'What values an admin allows on some fixtures and masters (levels 0..1). A `restrict` rule keeps your changes inside its range, and leaves a fixture as it was when you set a color or function it does not allow, or a value that only presets may set. Read this before building a look.',
    mimeType: RESOURCE_MIME,
  },
  {
    uri: 'beacon://groups',
    name: 'groups',
    title: 'Groups',
    description: 'Fixture groups: number, name and the fixtures (numbers and ids) in order.',
    mimeType: RESOURCE_MIME,
  },
  {
    uri: 'beacon://fixtures',
    name: 'fixtures',
    title: 'Fixtures',
    description:
      'Every fixture: number, name, type, capabilities, groups, position (and where that is in stage words) and DMX patch.',
    mimeType: RESOURCE_MIME,
  },
  {
    uri: 'beacon://room',
    name: 'room',
    title: 'Room objects',
    description:
      'The set pieces drawn on the plan and shown in 3D: the stage deck(s) (type "stage"; the stage itself is an object a user can move, resize or delete, and the UPSTAGE / AUDIENCE captions are text labels), risers, trusses, battens and pipes that hang fixtures (with their elevation), people with names, chairs, instruments, screens and labels. Same coordinates as fixtures; x/y is the centre, rotation is counter-clockwise seen from above.',
    mimeType: RESOURCE_MIME,
  },
];

export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'beacon://cuelists/{id}',
    name: 'cuelist',
    title: 'Cuelist',
    description: 'A cuelist with all its cues (values, timing, triggers and review state), by id.',
    mimeType: RESOURCE_MIME,
  },
] as const;

const canView = (actor: Actor): boolean => hasPermission(actor, 'show.view');

/** The resources this caller may read: the fixed ones and one per cuelist of the open show. */
export function listResources(services: Services, actor: Actor): ResourceInfo[] {
  if (!canView(actor)) return [];
  const list: ResourceInfo[] = [...STATIC];
  if (services.system.settings.currentShowId) {
    const { program } = openProgramReader(services);
    for (const cuelist of program.cuelists()) {
      list.push({
        uri: `beacon://cuelists/${cuelist.id}`,
        name: `cuelist-${cuelist.number}`,
        title: `Cuelist ${cuelist.number}: ${cuelist.name}`,
        description: `Cuelist ${cuelist.number} "${cuelist.name}" with its cues.`,
        mimeType: RESOURCE_MIME,
      });
    }
  }
  return list;
}

/** Read one resource as a JSON-serialisable value. Throws `BeaconError`. */
export function readResource(services: Services, actor: Actor, uri: string): unknown {
  if (!canView(actor))
    throw BeaconError.forbidden('Reading Beacon resources needs the "show.view" permission');
  const open = services.system.settings.currentShowId;
  const settings = services.system.settings;

  if (uri === 'beacon://show') {
    if (!open) return { open: false, message: 'No show is open.' };
    const { program, showId } = openProgramReader(services);
    const show = services.catalog.shows.require(showId);
    const venue = services.catalog.venues.require(show.venueId);
    const cues = program.cuelists().flatMap((l) => program.cues(l.id));
    return {
      open: true,
      show,
      venue: { id: venue.id, name: venue.name },
      showLocked: settings.showLocked,
      showLockedBy: settings.get('showLockedBy'),
      cuelistCount: program.cuelists().length,
      cueCount: cues.length,
      cuesPendingReview: cues.filter((c) => c.review?.status === 'pending').length,
    };
  }
  if (uri === 'beacon://venue') {
    if (!open) return { open: false, message: 'No show is open.' };
    const rig = loadRig(services);
    return {
      id: rig.venue.id,
      name: rig.venue.name,
      notes: rig.venue.notes ?? null,
      stage: { widthM: rig.plan.widthM, depthM: rig.plan.depthM },
      houseLook: rig.venue.settings.houseLook,
      coordinateSystem:
        'Origin downstage centre; +x is audience-right (stage left); +y is upstage; z is height (metres).',
      fixtureCount: rig.fixtures.length,
      groupCount: rig.groups.length,
    };
  }
  if (uri === 'beacon://presets') {
    if (!open) return [];
    return openProgramReader(services).program.presets();
  }
  if (uri === 'beacon://limits') return services.limits.limits;
  if (uri === 'beacon://groups') {
    if (!open) return [];
    const rig = loadRig(services);
    const numberOf = new Map(rig.fixtures.map((e) => [e.fixture.id as string, e.fixture.number]));
    return rig.groups.map((g) => {
      const fixtureIds = rig.groupFixtures.get(g.id) ?? [];
      return {
        id: g.id,
        number: g.number,
        name: g.name,
        color: g.color ?? null,
        members: g.members,
        /** Nested groups expanded, in order. */
        fixtureIds,
        fixtureNumbers: fixtureIds.map((id) => numberOf.get(id)).filter((n) => n !== undefined),
      };
    });
  }
  if (uri === 'beacon://room') {
    if (!open) return [];
    return readRoomObjects(openRigReader(services).rig.db);
  }
  if (uri === 'beacon://fixtures') {
    if (!open) return [];
    return loadRig(services).fixtures.map(fixtureData);
  }
  const cuelist = /^beacon:\/\/cuelists\/([^/?#]+)$/.exec(uri);
  if (cuelist) {
    if (!open) throw BeaconError.conflict('No show is open');
    const list = openProgramReader(services).program.cuelistWithCues(cuelist[1] as string);
    if (!list) throw BeaconError.notFound(`No cuelist with id "${cuelist[1]}"`);
    return list;
  }
  throw BeaconError.notFound(`Unknown resource "${uri}"`);
}
