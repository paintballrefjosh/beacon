import { fixtureVisualState } from '@beacon/core';
import type { CueRecord } from '@beacon/core';
import { z } from 'zod';
import { readRoomObjects } from '../catalog/room.js';
import { openProgramReader } from '../commands/program-support.js';
import { openRigReader } from '../commands/rig-support.js';
import { computeCueState } from '../playback/cue-state.js';
import { clusterSchema, describeEffect, effectLines, summarizeState } from './describe-state.js';
import { capabilityMatches, categoryName, loadRig, plural, rangeText, zoneMatches } from './rig.js';
import type { FixtureEntry, RigModel } from './rig.js';
import { cuelistRef, defineTool, findCue, findCuelist, pct } from './tool-kit.js';
import type { McpTool } from './types.js';

const COORDINATES =
  'Origin is downstage centre; +x is audience-right = stage left; +y is upstage; z is height. Metres.';

// ---- shared output shapes ------------------------------------------------------------------

export const fixtureOut = z.object({
  id: z.string(),
  number: z.number().int(),
  name: z.string(),
  type: z.string().describe('Manufacturer, model and mode.'),
  capabilities: z.array(z.string()),
  groups: z.array(z.string()),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() }),
  location: z.string().describe('Where it is, in stage words.'),
  universe: z.number().int().nullable(),
  address: z.number().int().nullable(),
});

export function fixtureData(e: FixtureEntry): z.input<typeof fixtureOut> {
  return {
    id: e.fixture.id,
    number: e.fixture.number,
    name: e.fixture.name,
    type: e.typeName,
    capabilities: e.capabilities,
    groups: e.groups.map((g) => g.name),
    position: { x: e.fixture.position.x, y: e.fixture.position.y, z: e.fixture.position.z },
    location: e.where,
    universe: e.fixture.patch?.universe ?? null,
    address: e.fixture.patch?.address ?? null,
  };
}

function fixtureLine(e: FixtureEntry): string {
  const groups = e.groups.length > 0 ? ` [${e.groups.map((g) => g.name).join(', ')}]` : '';
  const patch = e.fixture.patch
    ? ` @${e.fixture.patch.universe}.${e.fixture.patch.address}`
    : ' (unpatched)';
  return `#${e.fixture.number} ${e.fixture.name}${groups}: ${e.where}${patch}`;
}

// ---- describe_rig -------------------------------------------------------------------------------

const describeRig = defineTool({
  name: 'describe_rig',
  title: 'Describe the lighting rig',
  description:
    'Describe the lighting rig of the open show: fixtures grouped by type (with their capabilities, e.g. "RGBW color mixing", "moving head"), fixture numbers and names, groups, presets, and where fixtures are on stage in words (stage left/right/center, downstage/upstage, high/floor). START HERE before building looks. ' +
    COORDINATES +
    ' With a large rig the default is a compact summary per type and group; ask for detail "full" to list every fixture.',
  requires: ['show.view'],
  hints: { readOnly: true },
  input: z.object({
    detail: z
      .enum(['auto', 'summary', 'full'])
      .default('auto')
      .describe(
        '"full" lists every fixture, "summary" only types and groups. "auto" (default) lists fixtures when the rig has up to 60.',
      ),
  }),
  output: z.object({
    venue: z.object({
      name: z.string(),
      stage: z.object({ widthM: z.number(), depthM: z.number() }),
      /** Whether the venue's 3D view has a room model (glTF/MVR import). */
      hasRoomModel: z.boolean(),
    }),
    show: z.object({ name: z.string() }),
    coordinateSystem: z.string(),
    fixtureCount: z.number().int(),
    types: z.array(
      z.object({
        name: z.string(),
        capabilities: z.array(z.string()),
        count: z.number().int(),
        fixtureNumbers: z.array(z.number().int()),
      }),
    ),
    groups: z.array(
      z.object({
        id: z.string(),
        number: z.number().int(),
        name: z.string(),
        fixtureNumbers: z.array(z.number().int()),
        location: z.string(),
      }),
    ),
    presets: z.array(
      z.object({ name: z.string(), category: z.string(), number: z.number().int() }),
    ),
    fixtures: z.array(fixtureOut).optional(),
    roomObjects: z
      .array(
        z.object({
          type: z.string(),
          name: z.string(),
          x: z.number(),
          y: z.number(),
          elevationM: z.number().nullable(),
        }),
      )
      .describe(
        'Set pieces drawn on the plan and in 3D (the stage deck of type "stage", people, trusses, risers, chairs...), including the UPSTAGE / AUDIENCE text labels; empty when none. `venue.stage` is the box around the stage decks. Full details: the beacon://room resource.',
      ),
  }),
  run(input, env) {
    const rig = loadRig(env.services);
    const room = readRoomObjects(openRigReader(env.services).rig.db);
    const full = input.detail === 'full' || (input.detail === 'auto' && rig.fixtures.length <= 60);
    const types = new Map<string, { entries: FixtureEntry[] }>();
    for (const e of rig.fixtures) {
      const t = types.get(e.typeName) ?? { entries: [] };
      t.entries.push(e);
      types.set(e.typeName, t);
    }
    const groups = rig.groups.map((g) => {
      const ids = new Set(rig.groupFixtures.get(g.id) ?? []);
      const members = rig.fixtures.filter((e) => ids.has(e.fixture.id));
      return { group: g, members };
    });

    const lines: string[] = [];
    lines.push(
      `Venue "${rig.venue.name}", show "${rig.show.name}". Stage ${Math.round(rig.plan.widthM * 100) / 100} m wide x ${Math.round(rig.plan.depthM * 100) / 100} m deep. ${COORDINATES}`,
    );
    lines.push(`${plural(rig.fixtures.length, 'fixture')} in ${plural(types.size, 'type')}:`);
    for (const [name, t] of types) {
      lines.push(
        `- ${name}: ${plural(t.entries.length, 'fixture')} (${rangeText(t.entries.map((e) => e.fixture.number))}). ${t.entries[0]?.capabilities.join(', ') || 'no controllable attributes'}.`,
      );
    }
    if (rig.venue.scene?.model) {
      lines.push(`The 3D view has a room model ("${rig.venue.scene.model.name}").`);
    }
    if (room.length > 0) {
      const named = room.filter((o) => o.name).map((o) => `${o.name} (${o.type})`);
      lines.push(
        `The room has ${plural(room.length, 'set piece')}${named.length > 0 ? `: ${named.slice(0, 20).join(', ')}${named.length > 20 ? ', ...' : ''}` : ''}. Read beacon://room for positions.`,
      );
    }
    if (groups.length > 0) {
      lines.push('Groups:');
      for (const { group, members } of groups) {
        lines.push(
          `- ${group.name} (group ${group.number}): fixtures ${rangeText(members.map((m) => m.fixture.number)) || 'none'}${members.length > 0 ? `; ${groupLocation(members)}` : ''}`,
        );
      }
    } else lines.push('No groups are defined.');
    if (rig.presets.length > 0) {
      lines.push(
        `Presets: ${rig.presets.map((p) => `${p.name} (${categoryName(rig, p)} ${p.number})`).join(', ')}.`,
      );
    }
    if (full) {
      lines.push('Fixtures:');
      for (const e of rig.fixtures) lines.push(`- ${fixtureLine(e)}`);
    } else {
      lines.push('(Per-fixture detail omitted; use detail "full" or find_fixtures.)');
    }

    return {
      text: lines.join('\n'),
      data: {
        venue: {
          name: rig.venue.name,
          stage: { widthM: rig.plan.widthM, depthM: rig.plan.depthM },
          hasRoomModel: rig.venue.scene?.model !== undefined,
        },
        show: { name: rig.show.name },
        coordinateSystem: COORDINATES,
        fixtureCount: rig.fixtures.length,
        types: [...types].map(([name, t]) => ({
          name,
          capabilities: t.entries[0]?.capabilities ?? [],
          count: t.entries.length,
          fixtureNumbers: t.entries.map((e) => e.fixture.number),
        })),
        groups: groups.map(({ group, members }) => ({
          id: group.id,
          number: group.number,
          name: group.name,
          fixtureNumbers: members.map((m) => m.fixture.number),
          location: members.length > 0 ? groupLocation(members) : 'no fixtures',
        })),
        presets: rig.presets.map((p) => ({
          name: p.name,
          category: categoryName(rig, p),
          number: p.number,
        })),
        ...(full ? { fixtures: rig.fixtures.map(fixtureData) } : {}),
        roomObjects: room.slice(0, 100).map((o) => ({
          type: o.type,
          name: o.name,
          x: o.x,
          y: o.y,
          elevationM: o.elevationM ?? null,
        })),
      },
    };
  },
});

/** Where a group is, from the average position of its fixtures. */
function groupLocation(members: readonly FixtureEntry[]): string {
  const placed = members.filter((m) => m.zone.placed);
  if (placed.length === 0) return 'position not set';
  const sides = new Set(placed.map((m) => m.zone.side));
  const depths = new Set(placed.map((m) => m.zone.depth));
  const heights = new Set(placed.map((m) => m.zone.height));
  const parts: string[] = [];
  const first = (placed[0] as FixtureEntry).zone;
  if (sides.size > 1) parts.push('spread across the stage width');
  else if (first.side === 'center') parts.push('center');
  else parts.push(`stage ${first.side}`);
  parts.push(depths.size === 1 ? ([...depths][0] as string) : [...depths].join('/'));
  if (heights.size === 1 && heights.has('high')) parts.push('high');
  else if (heights.size === 1 && heights.has('floor')) parts.push('floor level');
  return parts.join(', ');
}

// ---- find_fixtures ------------------------------------------------------------------------------

const findFixtures = defineTool({
  name: 'find_fixtures',
  title: 'Find fixtures',
  description:
    'Search the rig. Filters combine (all must match): "query" (part of a fixture name), "type" (part of the manufacturer/model/mode), "group" (group name or number), "region" (stage words such as "stage left", "upstage center", "downstage", "overhead", "front of house"; "audience left" means stage right), "capability" (e.g. "color mixing", "RGBW", "moving head", "zoom") and "numbers" (a fixture number or range such as "101-108"). ' +
    COORDINATES,
  requires: ['show.view'],
  hints: { readOnly: true },
  input: z.object({
    query: z.string().max(100).optional().describe('Part of a fixture name.'),
    type: z
      .string()
      .max(100)
      .optional()
      .describe('Part of the fixture type (manufacturer, model, mode).'),
    group: z.string().max(100).optional().describe('A group name or number.'),
    region: z.string().max(100).optional().describe('Where on stage, in words.'),
    capability: z
      .string()
      .max(100)
      .optional()
      .describe('What it can do, e.g. "color mixing" or "moving head".'),
    numbers: z.string().max(100).optional().describe('A fixture number or range, e.g. "101-108".'),
    limit: z.number().int().min(1).max(500).default(100),
  }),
  output: z.object({
    count: z.number().int(),
    truncated: z.boolean(),
    fixtures: z.array(fixtureOut),
  }),
  run(input, env) {
    const rig: RigModel = loadRig(env.services);
    const lc = (s: string): string => s.trim().toLowerCase();
    let hits = rig.fixtures;
    if (input.query)
      hits = hits.filter((e) => lc(e.fixture.name).includes(lc(input.query as string)));
    if (input.type) {
      hits = hits.filter((e) =>
        lc(`${e.typeName} ${e.profile.shortName}`).includes(lc(input.type as string)),
      );
    }
    if (input.group) {
      const g = lc(input.group).replace(/^group\s+/, '');
      hits = hits.filter((e) =>
        e.groups.some((x) => lc(x.name) === g || String(x.number) === g || lc(x.name).includes(g)),
      );
    }
    if (input.region) hits = hits.filter((e) => zoneMatches(e.zone, input.region as string));
    if (input.capability)
      hits = hits.filter((e) => capabilityMatches(e, input.capability as string));
    if (input.numbers) {
      const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(input.numbers.trim());
      if (m) {
        const lo = Number(m[1]);
        const hi = Number(m[2] ?? m[1]);
        hits = hits.filter((e) => e.fixture.number >= lo && e.fixture.number <= hi);
      }
    }
    const truncated = hits.length > input.limit;
    const shown = hits.slice(0, input.limit);
    const text =
      hits.length === 0
        ? 'No fixtures match.'
        : [
            `${plural(hits.length, 'fixture')} match${truncated ? ` (showing the first ${input.limit})` : ''}:`,
            ...shown.map(
              (e) => `- ${fixtureLine(e)} - ${e.typeName}; ${e.capabilities.join(', ')}`,
            ),
          ].join('\n');
    return {
      text,
      data: { count: hits.length, truncated, fixtures: shown.map(fixtureData) },
    };
  },
});

// ---- cuelists -----------------------------------------------------------------------------------

function reviewTag(cue: CueRecord): 'pending' | 'approved' | null {
  return cue.review ? cue.review.status : null;
}

const listCuelists = defineTool({
  name: 'list_cuelists',
  title: 'List cuelists',
  description:
    'List the cuelists of the open show with their number, name, cue count, the cue that is playing now and how many cues are waiting for human review (cues you recorded stay "pending review" until a person approves them).',
  requires: ['show.view'],
  hints: { readOnly: true },
  input: z.object({}),
  output: z.object({
    pendingReviewCount: z.number().int(),
    cuelists: z.array(
      z.object({
        id: z.string(),
        number: z.number().int(),
        name: z.string(),
        cueCount: z.number().int(),
        activeCue: z.string().nullable(),
        pendingReview: z.number().int(),
      }),
    ),
  }),
  run(_input, env) {
    const { program } = openProgramReader(env.services);
    const lists = program.cuelists();
    const out = lists.map((l) => {
      const cues = program.cues(l.id);
      const activeId = env.services.playback.activeCueOf(l.id);
      const active = cues.find((c) => c.id === activeId);
      return {
        id: l.id,
        number: l.number,
        name: l.name,
        cueCount: cues.length,
        activeCue: active ? active.number : null,
        pendingReview: cues.filter((c) => c.review?.status === 'pending').length,
      };
    });
    const pending = out.reduce((n, l) => n + l.pendingReview, 0);
    const text =
      out.length === 0
        ? 'There are no cuelists yet. record_cue can create one.'
        : [
            `${plural(out.length, 'cuelist')}${pending > 0 ? `, ${plural(pending, 'cue')} pending review` : ''}:`,
            ...out.map(
              (l) =>
                `- Cuelist ${l.number} "${l.name}": ${plural(l.cueCount, 'cue')}${l.activeCue ? `, playing cue ${l.activeCue}` : ', not playing'}${l.pendingReview > 0 ? `, ${l.pendingReview} pending review` : ''}`,
            ),
          ].join('\n');
    return { text, data: { pendingReviewCount: pending, cuelists: out } };
  },
});

const cueOut = z.object({
  id: z.string(),
  number: z.string(),
  name: z.string(),
  mode: z.enum(['blocked', 'tracking']),
  fixtureCount: z.number().int(),
  fadeSec: z.number().describe('The cue fade time in seconds (one time for every parameter).'),
  trigger: z.string(),
  review: z.enum(['pending', 'approved']).nullable(),
  reviewIsNewCue: z
    .boolean()
    .nullable()
    .describe('For a pending cue: true when the cue did not exist before the AI recorded it.'),
});

function cueData(c: CueRecord): z.input<typeof cueOut> {
  const t = c.trigger;
  return {
    id: c.id,
    number: c.number,
    name: c.name,
    mode: c.mode,
    fixtureCount: Object.keys(c.values).length,
    fadeSec: c.timing.fadeSec,
    trigger:
      t.kind === 'go'
        ? 'go'
        : t.kind === 'timecode'
          ? `timecode ${t.frame}`
          : `${t.kind} ${t.waitSec}s`,
    review: reviewTag(c),
    reviewIsNewCue: c.review ? c.review.previous === null : null,
  };
}

const getCuelist = defineTool({
  name: 'get_cuelist',
  title: 'Get a cuelist',
  description:
    'Show a cuelist and its cues: number, name, mode (blocked = a complete look, tracking = only the changes), fade time, trigger, how many fixtures each cue sets, and whether a cue is pending human review. Use get_cue_state to see what a cue looks like.',
  requires: ['show.view'],
  hints: { readOnly: true },
  input: z.object({ cuelist: cuelistRef }),
  output: z.object({
    id: z.string(),
    number: z.number().int(),
    name: z.string(),
    settings: z.object({
      priority: z.number(),
      intensityMerge: z.enum(['HTP', 'LTP']),
      unrecordedFixtures: z.enum(['release', 'hold']),
      releaseTimeSec: z.number(),
      wrap: z.boolean(),
      backFromFirst: z
        .enum(['default', 'stay', 'release', 'last'])
        .describe(
          'What Back does on the first cue: default = the general setting, stay = stay on cue 1 (a wrapping list goes to its last cue), release, or last.',
        ),
      master: z.number(),
      autoPlay: z.boolean().describe('Runs GO by itself each time a show has opened.'),
      effectSync: z
        .enum(['cuelist', 'tempo'])
        .describe('Where effects count from: the cuelist start, or the shared tempo beat.'),
    }),
    activeCue: z.string().nullable(),
    cues: z.array(cueOut),
  }),
  run(input, env) {
    const list = findCuelist(env, input.cuelist);
    const { program } = openProgramReader(env.services);
    const cues = program.cues(list.id);
    const activeId = env.services.playback.activeCueOf(list.id);
    const active = cues.find((c) => c.id === activeId);
    const lines = [
      `Cuelist ${list.number} "${list.name}": ${plural(cues.length, 'cue')}; ${list.intensityMerge} intensity, priority ${list.priority}, ${list.wrap ? 'wraps' : 'does not wrap'}, master ${pct(list.masterLevel)}%.${active ? ` Playing cue ${active.number}.` : ''}`,
    ];
    for (const c of cues) {
      const d = cueData(c);
      lines.push(
        `- Cue ${c.number}${c.name ? ` "${c.name}"` : ''}: ${c.mode}, ${d.fixtureCount} fixtures, fade ${c.timing.fadeSec}s, trigger ${d.trigger}${c.review ? `, PENDING REVIEW (${c.review.previous === null ? 'new cue' : 'changed'} by ${c.review.by.displayName})` : ''}`,
      );
    }
    return {
      text: lines.join('\n'),
      data: {
        id: list.id,
        number: list.number,
        name: list.name,
        settings: {
          priority: list.priority,
          intensityMerge: list.intensityMerge,
          unrecordedFixtures: list.unrecordedFixtures,
          releaseTimeSec: list.releaseTimeSec,
          wrap: list.wrap,
          backFromFirst: list.backFromFirst,
          master: list.masterLevel,
          autoPlay: list.autoPlay,
          effectSync: list.effectSync,
        },
        activeCue: active?.number ?? null,
        cues: cues.map(cueData),
      },
    };
  },
});

const getCueState = defineTool({
  name: 'get_cue_state',
  title: 'Get the resolved look of a cue',
  description:
    'What a cue looks like when it plays, without playing it (nothing changes on stage): per group of fixtures the intensity and color in words ("Front wash (101-108): 80%, warm white"), plus pan/tilt and other attributes. Tracking cues are resolved against the cues before them. Use this to check a cue you recorded.',
  requires: ['show.view'],
  hints: { readOnly: true },
  input: z.object({
    cuelist: cuelistRef,
    cue: z.string().min(1).max(100).describe('The cue number (e.g. "5"), name or id.'),
  }),
  output: z.object({
    cuelist: z.object({ id: z.string(), number: z.number().int(), name: z.string() }),
    cue: cueOut,
    lines: z.array(z.string()),
    groups: z.array(clusterSchema),
    effects: z
      .array(z.string())
      .describe('The effects running in the cue (chases, waves...) in words.'),
    releasedFixtures: z.number().int(),
    diagnostics: z.array(z.string()),
  }),
  run(input, env) {
    const list = findCuelist(env, input.cuelist);
    const cue = findCue(env, list, input.cue);
    const rig = loadRig(env.services);
    const state = computeCueState(env.services, list.id, cue.id, 'none');
    const summary = summarizeState(rig, state, 'look');
    const header = `Cue ${cue.number}${cue.name ? ` "${cue.name}"` : ''} in cuelist ${list.number} "${list.name}" (${cue.mode}${cue.review ? `, PENDING REVIEW` : ''}):`;
    const text = [
      header,
      ...(summary.lines.length > 0 ? summary.lines.map((l) => `- ${l}`) : ['- (sets no fixtures)']),
      ...(state.released.length > 0
        ? [`Releases ${plural(state.released.length, 'fixture')} that earlier cues set.`]
        : []),
      ...effectLines(rig, state.effects, env.services.playback.tempo().bpm),
    ].join('\n');
    return {
      text,
      data: {
        cuelist: { id: list.id, number: list.number, name: list.name },
        cue: cueData(cue),
        lines: summary.lines,
        groups: summary.clusters,
        effects: state.effects.map((e) =>
          describeEffect(rig, e.effect, env.services.playback.tempo().bpm),
        ),
        releasedFixtures: state.released.length,
        diagnostics: state.diagnostics.map((d) => d.message),
      },
    };
  },
});

// ---- live state ---------------------------------------------------------------------------------

const getLiveState = defineTool({
  name: 'get_live_state',
  title: 'Get what is on stage now',
  description:
    'What is happening on stage right now: which cue each cuelist is playing, the Grand Master and blackout, whether Show Lock is on, which fixtures are lit (grouped, in words), and the state of your own programmer (blind or live, selection). Read-only.',
  requires: ['show.view'],
  hints: { readOnly: true },
  input: z.object({}),
  output: z.object({
    showLocked: z.boolean(),
    grandMaster: z.number(),
    blackout: z.boolean(),
    cuelists: z.array(
      z.object({
        number: z.number().int(),
        name: z.string(),
        activeCue: z.string().nullable(),
        nextCue: z.string().nullable(),
        progressPercent: z.number(),
        releasing: z.boolean(),
        paused: z.boolean(),
      }),
    ),
    onStage: z.array(z.string()),
    programmer: z.object({
      mode: z.enum(['live', 'blind']),
      selectedFixtures: z.array(z.number().int()),
      fixturesProgrammed: z.number().int(),
    }),
  }),
  run(_input, env) {
    const { services } = env;
    const compiled = services.program.ensureFresh();
    const rig = loadRig(services);
    const playback = services.playback.snapshot();
    let onStage: string[] = [];
    if (compiled) {
      const live = services.engine.getSlotValues();
      if (live && live.programVersion === compiled.version) {
        const fixtures = fixtureVisualState(live.values, compiled.visual);
        onStage = summarizeState(rig, { look: {}, fixtures: fixtures as never }, 'lit').lines;
      }
    }
    const buffer = services.programmer.view(env.actor);
    const numberOf = new Map(rig.fixtures.map((e) => [e.fixture.id as string, e.fixture.number]));
    const selected = buffer.selection.map((id) => numberOf.get(id)).filter((n) => n !== undefined);
    const lines = [
      `Show Lock is ${services.system.settings.showLocked ? 'ON (AI changes are refused)' : 'off'}. Grand Master ${pct(playback.grandMaster)}%${playback.blackout ? ', BLACKOUT is on' : ''}.`,
      ...playback.cuelists.map(
        (c) =>
          `- Cuelist ${c.number} "${c.name}": ${c.activeCueNumber ? `playing cue ${c.activeCueNumber}${c.activeCueName ? ` "${c.activeCueName}"` : ''}${c.progress < 1 ? ` (${pct(c.progress)}% through its fade)` : ''}` : 'not playing'}${c.nextCueNumber ? `, next ${c.nextCueNumber}` : ''}${c.releasing ? ', releasing' : ''}${c.paused ? ', PAUSED (fade and timers frozen)' : ''}`,
      ),
      onStage.length > 0 ? 'Lit now:' : 'No fixtures are lit.',
      ...onStage.map((l) => `- ${l}`),
      `Your workspace is ${buffer.mode.toUpperCase()}${buffer.mode === 'blind' ? ' (staged only, nothing you do there changes the stage)' : ' (your edits are on stage)'}; ${plural(selected.length, 'fixture')} selected, ${plural(Object.keys(buffer.values).length, 'fixture')} programmed.`,
    ];
    return {
      text: lines.join('\n'),
      data: {
        showLocked: services.system.settings.showLocked,
        grandMaster: playback.grandMaster,
        blackout: playback.blackout,
        cuelists: playback.cuelists.map((c) => ({
          number: c.number,
          name: c.name,
          activeCue: c.activeCueNumber,
          nextCue: c.nextCueNumber,
          progressPercent: pct(c.progress),
          releasing: c.releasing,
          paused: c.paused,
        })),
        onStage,
        programmer: {
          mode: buffer.mode,
          selectedFixtures: selected,
          fixturesProgrammed: Object.keys(buffer.values).length,
        },
      },
    };
  },
});

// ---- rdm ----------------------------------------------------------------------------------------

const rdmStatus = defineTool({
  name: 'rdm_status',
  title: 'RDM device status',
  description:
    'Devices with RDM errors, warnings and lamp hours. RDM (remote device management) is not available in this version of Beacon yet, so this reports that.',
  requires: ['rdm.view'],
  hints: { readOnly: true },
  input: z.object({}),
  output: z.object({ available: z.boolean(), message: z.string(), devices: z.array(z.string()) }),
  run() {
    const message = 'RDM not available yet. It is planned for a later release of Beacon.';
    return Promise.resolve({ text: message, data: { available: false, message, devices: [] } });
  },
});

export const readTools: McpTool[] = [
  describeRig,
  findFixtures,
  listCuelists,
  getCuelist,
  getCueState,
  getLiveState,
  rdmStatus,
];
