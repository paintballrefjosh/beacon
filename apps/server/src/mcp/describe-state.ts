import { isEndedRef } from '@beacon/core';
import type { AttributeValue, EffectInstance, StatePreview } from '@beacon/core';
import { z } from 'zod';
import { nameColor } from './colors.js';
import { rangeText } from './rig.js';
import type { FixtureEntry, RigModel } from './rig.js';

/** One line of a look: fixtures that share the same state, named by their group when they are one. */
export const clusterSchema = z.object({
  label: z
    .string()
    .describe(
      'Group name (or fixture numbers) with the fixture numbers, e.g. "Front wash (101-108)".',
    ),
  group: z
    .string()
    .nullable()
    .describe('The group these fixtures make up, if they are exactly one.'),
  fixtureNumbers: z.array(z.number().int()),
  intensityPercent: z
    .number()
    .nullable()
    .describe('0-100; null when the look does not set intensity.'),
  color: z.string().nullable().describe('Color in words, null for fixtures without color.'),
  position: z.string().nullable().describe('Pan/tilt values in percent, if the look sets them.'),
  other: z.array(z.string()).describe('Any other attributes the look sets ("zoom 40%").'),
  description: z.string().describe('The same line as in the text summary.'),
});
export type Cluster = z.infer<typeof clusterSchema>;

const COLOR_KEYS = /^(Color|ColorAdd_|ColorSub_|CTO|CTC|CTB|Tint|HSB_)/;

interface FixtureState {
  entry: FixtureEntry;
  intensity: number | null;
  color: string | null;
  position: string | null;
  other: string[];
}

function rawPercent(value: AttributeValue | undefined): number | null {
  return value?.kind === 'raw' ? Math.round(value.value * 100) : null;
}

function otherOf(rig: RigModel, attrs: Record<string, { value: AttributeValue }>): string[] {
  const out: string[] = [];
  for (const [key, entry] of Object.entries(attrs)) {
    const base = key.split('.')[0] as string;
    if (base === 'Dimmer' || base === 'Pan' || base === 'Tilt' || COLOR_KEYS.test(base)) continue;
    const v = entry.value;
    if (v.kind === 'preset') {
      if (isEndedRef(v)) continue;
      const preset = rig.presets.find((p) => p.id === v.presetId);
      const changed = v.except ? ` (except ${v.except.join(', ')})` : '';
      out.push(`preset "${preset?.name ?? v.presetId}"${changed}`);
    } else if (v.kind === 'raw') out.push(`${key} ${Math.round(v.value * 100)}%`);
    else if (v.kind === 'capability') out.push(`${key}: ${v.id}`);
  }
  return out.sort();
}

function signature(s: FixtureState): string {
  return JSON.stringify([s.intensity, s.color, s.position, s.other]);
}

/** Which fixtures to describe: those the look sets (`'look'`) or those that are lit (`'lit'`). */
export type Scope = 'look' | 'lit';

/**
 * Describe a resolved look in words, one line per group of fixtures that share a state:
 * "Front wash (101-108): 80%, warm white". Works for cue states, programmer previews and live output.
 */
export function summarizeState(
  rig: RigModel,
  preview: Pick<StatePreview, 'look' | 'fixtures'>,
  scope: Scope = 'look',
): { lines: string[]; clusters: Cluster[]; fixtureCount: number } {
  const byId = new Map(rig.fixtures.map((e) => [e.fixture.id as string, e]));
  const visual = new Map(preview.fixtures.map((f) => [f.fixtureId as string, f]));
  const states: FixtureState[] = [];
  const ids =
    scope === 'look'
      ? Object.keys(preview.look)
      : preview.fixtures.filter((f) => f.intensity > 0.004).map((f) => f.fixtureId as string);
  for (const id of ids) {
    const entry = byId.get(id);
    if (!entry) continue;
    const look =
      (preview.look as Record<string, Record<string, { value: AttributeValue }>>)[id] ?? {};
    const v = visual.get(id);
    const hasColor = entry.capabilities.some((c) => /color|white/.test(c));
    const dimmer = rawPercent(look['Dimmer']?.value);
    const intensity = v ? Math.round(v.intensity * 100) : dimmer;
    const color =
      v && hasColor && (intensity === null || intensity > 0 || scope === 'look')
        ? nameColor(v.color)
        : null;
    let position: string | null = null;
    const pan =
      rawPercent(look['Pan']?.value) ??
      (v?.pan !== undefined && scope === 'lit' ? Math.round(v.pan * 100) : null);
    const tilt =
      rawPercent(look['Tilt']?.value) ??
      (v?.tilt !== undefined && scope === 'lit' ? Math.round(v.tilt * 100) : null);
    if (pan !== null || tilt !== null) {
      position = [pan !== null ? `pan ${pan}%` : null, tilt !== null ? `tilt ${tilt}%` : null]
        .filter(Boolean)
        .join(', ');
    }
    states.push({ entry, intensity, color, position, other: otherOf(rig, look) });
  }

  // Cluster fixtures with identical state.
  const bySignature = new Map<string, FixtureState[]>();
  for (const s of states) {
    const key = signature(s);
    const list = bySignature.get(key);
    if (list) list.push(s);
    else bySignature.set(key, [s]);
  }

  const clusters: Cluster[] = [];
  for (const members of bySignature.values()) {
    const first = members[0] as FixtureState;
    const parts = labelClusters(
      rig,
      members.map((m) => m.entry),
    );
    for (const part of parts) {
      const bits: string[] = [];
      if (first.intensity !== null) bits.push(`${first.intensity}%`);
      if (first.color) bits.push(first.color);
      if (first.position) bits.push(first.position);
      bits.push(...first.other);
      const description = `${part.label}: ${bits.join(', ') || 'no values'}`;
      clusters.push({
        label: part.label,
        group: part.group,
        fixtureNumbers: part.numbers,
        intensityPercent: first.intensity,
        color: first.color,
        position: first.position,
        other: first.other,
        description,
      });
    }
  }
  clusters.sort((a, b) => (a.fixtureNumbers[0] ?? 0) - (b.fixtureNumbers[0] ?? 0));
  return { lines: clusters.map((c) => c.description), clusters, fixtureCount: states.length };
}

/**
 * Name sets of fixtures: whole groups first (largest first), then the remaining fixtures by number.
 */
function labelClusters(
  rig: RigModel,
  members: readonly FixtureEntry[],
): { label: string; group: string | null; numbers: number[] }[] {
  const inCluster = new Set(members.map((m) => m.fixture.id as string));
  const covered = new Set<string>();
  const out: { label: string; group: string | null; numbers: number[] }[] = [];
  const numberOf = new Map(members.map((m) => [m.fixture.id as string, m.fixture.number]));
  const idsOf = (g: { id: string }): string[] => rig.groupFixtures.get(g.id) ?? [];
  const candidates = rig.groups
    .filter((g) => idsOf(g).length > 0 && idsOf(g).every((id) => inCluster.has(id)))
    .sort((a, b) => idsOf(b).length - idsOf(a).length);
  for (const g of candidates) {
    const ids = idsOf(g);
    if (ids.every((id) => covered.has(id))) continue;
    const numbers = ids.map((id) => numberOf.get(id) as number);
    for (const id of ids) covered.add(id);
    out.push({ label: `${g.name} (${rangeText(numbers)})`, group: g.name, numbers });
  }
  const rest = members.filter((m) => !covered.has(m.fixture.id as string));
  if (rest.length > 0) {
    const numbers = rest.map((m) => m.fixture.number);
    const names = rest.length === 1 ? ` "${rest[0]?.fixture.name}"` : '';
    out.push({
      label: `${rest.length === 1 ? 'Fixture' : 'Fixtures'} ${rangeText(numbers)}${names}`,
      group: null,
      numbers,
    });
  }
  return out;
}

/**
 * Describe an effect in words: what it does, to which fixtures and how fast, e.g.
 * `"Chase" (Front wash (101-108)): color chase through 3 colors, locked to the tempo x1
 * (120 steps a minute at 120 BPM), phase spread 360 degrees`.
 */
export function describeEffect(rig: RigModel, effect: EffectInstance, bpm: number): string {
  const byId = new Map(rig.fixtures.map((e) => [e.fixture.id as string, e.fixture.number]));
  const groupId = effect.targets.groupId as string | undefined;
  const group = groupId === undefined ? undefined : rig.groups.find((g) => g.id === groupId);
  const numbers = (effect.targets.fixtureIds ?? [])
    .map((id) => byId.get(id as string))
    .filter((n): n is number => n !== undefined);
  const where = [
    group ? group.name : null,
    numbers.length > 0 ? `fixtures ${rangeText(numbers)}` : null,
  ]
    .filter(Boolean)
    .join(' + ');
  const attributes = Array.isArray(effect.attributes)
    ? effect.attributes.join(', ')
    : effect.attributes;
  let what: string;
  switch (effect.kind) {
    case 'color-chase':
      what = `color chase through ${effect.colors?.length ?? 0} colors`;
      break;
    case 'position-shape':
      what = `${effect.shape ?? 'circle'} movement (pan/tilt)`;
      break;
    case 'spatial':
      what = `${effect.waveform ?? 'sine'} wave ${effect.overlap ? '' : 'travelling '}along ${effect.spatial?.axis ?? 'x'} on ${attributes}`;
      break;
    default:
      what = `${effect.waveform ?? 'sine'} wave on ${attributes}`;
  }
  const rate =
    effect.rate.mode === 'tempo'
      ? `locked to the tempo x${effect.rate.multiplier} (${Math.round(bpm * effect.rate.multiplier * 100) / 100} cycles a minute at ${bpm} BPM)`
      : `${effect.rate.hz} Hz`;
  const { overlap } = effect;
  const spread = overlap
    ? `, fixtures take turns${effect.kind === 'spatial' ? ' in order of position' : ''} with ${Math.round(overlap.amount * 100)}% overlap (one cycle is ${overlap.per === 'fixture' ? "one fixture's turn" : 'a pass over all fixtures'})`
    : effect.phase.spreadDeg > 0
      ? `, phase spread ${effect.phase.spreadDeg} degrees`
      : '';
  return `"${effect.name}"${where ? ` (${where})` : ''}: ${what}, ${rate}${spread}`;
}

/** The effects of a look as text lines (one per effect, with a heading); empty when none. */
export function effectLines(
  rig: RigModel,
  effects: Pick<StatePreview, 'effects'>['effects'],
  bpm: number,
): string[] {
  const lines = effects.map(
    (e) =>
      `${describeEffect(rig, e.effect, bpm)}${
        e.source.kind === 'tracked' ? ` (tracked from cue ${e.source.cueNumber})` : ''
      }`,
  );
  return lines.length === 0 ? [] : ['Effects:', ...lines.map((l) => `- ${l}`)];
}
