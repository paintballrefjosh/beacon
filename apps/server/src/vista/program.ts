// Turns what cues.ts read into Beacon presets, cues and effects. Pure: fixtures are
// addressed by number and presets by their Vista id until import.ts knows Beacon's ids.
import { createHash } from 'node:crypto';
import type { FixtureMode } from '@beacon/core';
import type { RawValue, VistaCue, VistaCuelist, VistaEffect, VistaStep } from './cues.js';

export type EffectSwing = 'above' | 'around' | 'below';

/** A Beacon effect, targets still as fixture numbers. */
export interface ProgramEffect {
  name: string;
  targets: { fixtureIds: number[] };
  kind: 'waveform';
  attributes: string[];
  rate: { mode: 'hz'; hz: number };
  grouping: { blocks: number; wings: number; direction: 'forward' };
  waveform: string;
  duty?: number;
  size: number;
  offset: number;
  mode: 'relative' | 'absolute';
  phase: { start: number; spreadDeg: number };
}

type Mode = Pick<FixtureMode, 'channels'>;

const clamp = (v: number): number => Math.min(1, Math.max(0, v));
const round = (v: number): number => Math.round(v * 1e6) / 1e6;

const RGB: Record<string, [string, string]> = {
  '0005': ['ColorAdd_R', 'ColorSub_C'],
  '0006': ['ColorAdd_G', 'ColorSub_M'],
  '0007': ['ColorAdd_B', 'ColorSub_Y'],
};
/** Vista's codes for the emitters beyond RGB, in the order the fixture's channels have them. */
const EXTRA = ['0023', '0024', '0025'];

/**
 * The Beacon attribute and 0..1 value for one Vista value on a fixture mode, or null when the
 * code is one this converter does not understand (or the mode has no such channel).
 */
export function mapValue(
  { code, instance, value }: Pick<RawValue, 'code' | 'instance' | 'value'>,
  mode: Mode,
): { attribute: string; value: number } | null {
  const has = new Set<string>(mode.channels.map((c) => c.attribute));
  const out = (attribute: string, v: number) =>
    has.has(attribute) ? { attribute, value: round(clamp(v)) } : null;
  if (code === '0000') {
    // A fixture with colour channels but no dimmer gets Beacon's virtual dimmer.
    const virtual = !has.has('Dimmer') && [...has].some((a) => a.startsWith('ColorAdd_'));
    return virtual
      ? { attribute: 'Dimmer', value: round(clamp(value / 100)) }
      : out('Dimmer', value / 100);
  }
  const rgb = RGB[code];
  if (rgb) {
    const [add, sub] = rgb;
    return out(add, value / 100) ?? out(sub, 1 - value / 100);
  }
  if (EXTRA.includes(code)) {
    const extras = mode.channels
      .map((c): string => c.attribute)
      .filter((a) => a.startsWith('ColorAdd_') && !/_[RGB]$/.test(a));
    const attribute = extras[EXTRA.indexOf(code)];
    return attribute ? out(attribute, value / 100) : null;
  }
  // Pan and tilt run from -100 to +100 over the fixture's whole travel.
  if (code === '0003') return out('Pan', value / 200 + 0.5);
  if (code === '0004') return out('Tilt', value / 200 + 0.5);
  if (code === '002d') return out(instance === 0 ? 'Haze1' : 'Fan1', value / 100);
  return null;
}

function uuid(text: string): string {
  const h = createHash('sha1').update(text).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const WAVEFORMS: Record<string, string> = { Sine: 'sine', Square: 'square', Ramp: 'triangle' };

/** Where a wave sits against the cue's level, as a multiple of its size. */
const SWING: Record<EffectSwing, number> = { above: 0.5, around: 0, below: -0.5 };

/**
 * A Beacon effect (targets as fixture numbers), or a reason it could not be made. How Vista
 * places a wave against the cue's level is not known from the file, so `swing` chooses it.
 */
export function mapEffect(
  effect: VistaEffect,
  patched: { has(fixture: number): boolean },
  swing: EffectSwing = 'above',
): { effects: ProgramEffect[]; skipped?: undefined } | { skipped: string; effects?: undefined } {
  if (!(swing in SWING))
    throw new Error(`effectSwing must be one of ${Object.keys(SWING).join(', ')}`);
  if (effect.kind === 'unknown') return { skipped: 'no fixtures or settings found' };
  if (effect.kind === 'ColourEffect') return { skipped: 'color effects are not converted' };
  // Beacon starts the fixtures with a larger phase first, so the play order is reversed.
  const fixtures = effect.playOrder.filter((n) => patched.has(n)).reverse();
  if (fixtures.length === 0) return { skipped: 'none of its fixtures are patched' };

  const base: Pick<
    ProgramEffect,
    'name' | 'targets' | 'kind' | 'attributes' | 'rate' | 'grouping'
  > = {
    name: effect.name ?? 'Vista effect',
    targets: { fixtureIds: fixtures },
    kind: 'waveform',
    attributes: ['Dimmer'],
    rate: { mode: 'hz', hz: round((effect.bpm * effect.rate) / 60) },
    grouping: { blocks: 1, wings: 1, direction: 'forward' },
  };
  const spreadDeg = round(clamp(effect.stagger) * 360);
  const degrees = (cycles: number): number => round((((cycles % 1) + 1) % 1) * 360);

  if (effect.kind === 'WaveEffect') {
    const saw = effect.backward ? 'sawDown' : 'sawUp';
    const waveform = effect.waveform === 'Sawtooth' ? saw : WAVEFORMS[effect.waveform ?? ''];
    if (!waveform) return { skipped: 'unknown wave shape' };
    const size = round(clamp(effect.size * effect.masterSize));
    return {
      effects: [
        {
          ...base,
          waveform,
          size,
          offset: round(size * SWING[swing]),
          mode: 'relative',
          phase: { start: degrees(effect.offset), spreadDeg },
        },
      ],
    };
  }

  // A swing between two held levels is a square wave between them. Each step names the fixtures
  // it holds a level for (nothing there means off), and only those fixtures run the effect, even
  // when the effect's own fixture lists name more of them. Fixtures with different levels need
  // their own wave.
  const [a, b] = effect.steps;
  const sane = (s: VistaStep | undefined): s is VistaStep & { levels: Map<number, number> } =>
    s !== undefined && s.beats > 0 && s.beats <= 64 && s.levels !== null;
  if (effect.steps.length !== 2 || !sane(a) || !sane(b)) {
    return { skipped: 'only two-step swings are converted' };
  }
  const groups = new Map<string, number[]>(); // "levelA levelB" -> its fixtures, in play order
  for (const n of fixtures) {
    if (!a.levels.has(n) && !b.levels.has(n)) continue;
    const key = `${round(a.levels.get(n) ?? 0)} ${round(b.levels.get(n) ?? 0)}`;
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  if (groups.size === 0) return { skipped: 'no fixture has a level in its steps' };
  const made: ProgramEffect[] = [];
  for (const [key, members] of groups) {
    const [levelA = 0, levelB = 0] = key.split(' ').map(Number);
    if (levelA < 0 || levelA > 100 || levelB < 0 || levelB > 100) {
      return { skipped: 'step level out of range' };
    }
    const high = levelA >= levelB ? a : b;
    const highLevel = Math.max(levelA, levelB);
    const lowLevel = Math.min(levelA, levelB);
    const duty = round(high.beats / (a.beats + b.beats));
    made.push({
      ...base,
      targets: { fixtureIds: members },
      waveform: 'square',
      duty,
      size: round(clamp(((highLevel - lowLevel) / 100) * effect.size * effect.masterSize)),
      offset: round(lowLevel / 100),
      mode: 'absolute',
      phase: { start: high === a ? 0 : degrees(duty), spreadDeg },
    });
  }
  return { effects: made };
}

function category(attributes: string[]): 'Color' | 'Position' | 'All' {
  if (attributes.every((a) => a.startsWith('Color'))) return 'Color';
  if (attributes.every((a) => a === 'Pan' || a === 'Tilt')) return 'Position';
  return 'All';
}

function mostCommon(values: number[]): number {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
}

export interface ProgramInput {
  cuelists: VistaCuelist[];
  presetNames: ReadonlyMap<string, string>;
  /** Fixture number to its Beacon fixture mode (patched fixtures only). */
  modes: ReadonlyMap<number, Mode>;
  cueNumbers?: Record<string, string[]>;
  effectSwing?: EffectSwing;
}

export function buildProgram({
  cuelists,
  presetNames,
  modes,
  cueNumbers = {},
  effectSwing,
}: ProgramInput) {
  const skippedValues = new Map<string, number>();
  const skippedEffects = new Map<string, number>();
  /** preset id -> "fixture attribute" -> values */
  const seen = new Map<string, Map<string, number[]>>();
  const count = (map: Map<string, number>, key: string) => map.set(key, (map.get(key) ?? 0) + 1);

  type Values = Map<string, { value: number; preset: string | null }>;
  const mapped = cuelists.map((list) => ({
    name: list.name,
    cues: list.cues.map((cue: VistaCue) => {
      const values: Values = new Map(); // "fixture attribute" -> value
      for (const raw of cue.values) {
        const mode = raw.fixture === undefined ? undefined : modes.get(raw.fixture);
        if (!mode) continue;
        const result = mapValue(raw, mode);
        if (!result) {
          count(skippedValues, raw.code);
          continue;
        }
        const key = `${raw.fixture} ${result.attribute}`;
        values.set(key, { value: result.value, preset: raw.preset });
        if (!raw.preset) continue;
        const preset = seen.get(raw.preset) ?? new Map<string, number[]>();
        seen.set(raw.preset, preset);
        preset.set(key, [...(preset.get(key) ?? []), result.value]);
      }
      return { cue, values };
    }),
  }));

  let unnamed = 0;
  const presets = [...seen].map(([id, entries]) => {
    const values = new Map([...entries].map(([key, all]) => [key, mostCommon(all)]));
    return {
      id,
      name: presetNames.get(id) ?? `Vista preset ${++unnamed}`,
      category: category([...values.keys()].map((key) => key.split(' ')[1] ?? '')),
      values,
    };
  });
  const byId = new Map(presets.map((p) => [p.id, p]));

  const lists = mapped.map((list) => ({
    name: list.name || 'Unnamed cuelist',
    cues: list.cues.map(({ cue, values }, index) => {
      const effects: (ProgramEffect & { id: string })[] = [];
      const used = new Map<string, number>();
      for (const source of cue.effects) {
        const result = mapEffect(source, modes, effectSwing);
        if (!result.effects) {
          count(skippedEffects, `${list.name}: ${source.name} (${result.skipped})`);
          continue;
        }
        for (const effect of result.effects) {
          // The same effect in the next cue keeps its id.
          const text = JSON.stringify(effect);
          const copy = used.get(text) ?? 0;
          used.set(text, copy + 1);
          effects.push({ id: uuid(`${list.name} ${copy} ${text}`), ...effect });
        }
      }
      return {
        number: cueNumbers[list.name]?.[index] ?? String(index + 1),
        name: cue.name,
        fadeSec: cue.fadeSec,
        // The first cue has nothing to follow.
        followSec: index === 0 ? null : cue.followSec,
        values: [...values].map(([key, { value, preset }]) => {
          const [fixture, attribute = ''] = key.split(' ');
          // Link to the preset only where it holds exactly this value.
          const linked = preset !== null && byId.get(preset)?.values.get(key) === value;
          return { fixture: Number(fixture), attribute, value, preset: linked ? preset : null };
        }),
        effects,
      };
    }),
  }));

  return { presets, cuelists: lists, skippedValues, skippedEffects };
}
