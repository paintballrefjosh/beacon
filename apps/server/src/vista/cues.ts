// Cuelists, cue values, presets and effects from the decompressed body of a `.v3s` file. Like
// vista.mjs, every offset here was worked out from one show and checked against screenshots of it.
//
// Records start with their type name as a string, then a 4-byte object id. `Clip` is a cuelist;
// the `Cue` records after it are its cues. A cue holds one `FeatureEvent` per fixture and value,
// and a `MultiFeatureEffect` per effect.
import { encodeString, readString } from './show-file.js';
import type { FixtureNumbers } from './show-file.js';

export interface RawValue {
  fixture: number | undefined;
  value: number;
  code: string;
  instance: number;
  preset: string | null;
}
export interface VistaStep {
  beats: number;
  level: number;
  levels: Map<number, number> | null;
}
export interface VistaEffect {
  name: string | null;
  kind: 'SwingEffect' | 'WaveEffect' | 'ColourEffect' | 'unknown';
  bpm: number;
  masterSize: number;
  stagger: number;
  playOrder: number[];
  size: number;
  backward: boolean;
  rate: number;
  offset: number;
  waveform: string | null;
  steps: VistaStep[];
}
export interface VistaCue {
  name: string;
  values: RawValue[];
  fadeSec: number;
  followSec: number | null;
  effects: VistaEffect[];
}
export interface VistaCuelist {
  name: string;
  cues: VistaCue[];
}

const tag = (name: string): Buffer => encodeString(name);
const after = (name: string): number => tag(name).length;

function positions(data: Buffer, name: string): number[] {
  const needle = tag(name);
  const found: number[] = [];
  for (let at = data.indexOf(needle); at >= 0; at = data.indexOf(needle, at + 1)) found.push(at);
  return found;
}

type Index = Record<
  | 'Clip'
  | 'Cue'
  | 'Step'
  | 'FeatureEvent'
  | 'MultiFeatureEffect'
  | 'SwingEffect'
  | 'WaveEffect'
  | 'ColourEffect'
  | 'EffectRateController'
  | 'EffectSizeController'
  | 'EffectPhaser'
  | 'FixtureEffectSequencer'
  | 'SineWaveform'
  | 'SquareWaveform'
  | 'SawtoothWaveform'
  | 'RampWaveform'
  | 'Preset',
  number[]
>;

/** The positions in a sorted list that fall inside [from, to). */
const within = (sorted: number[], from: number, to: number): number[] =>
  sorted.filter((p) => p >= from && p < to);

/**
 * Seven fade slots: a "no value" flag, microseconds when it has one, then 6 bytes we skip. They
 * follow a count of six and one more byte, after a header whose length varies a little.
 */
function readFade(data: Buffer, nameEnd: number): number {
  const marker = data.indexOf(Buffer.from([0, 0, 0, 6, 1]), nameEnd + 30);
  if (marker < 0 || marker > nameEnd + 100) throw new Error(`no fade times at byte ${nameEnd}`);
  let at = marker + 5;
  const slots: (number | null)[] = [];
  for (let i = 0; i < 7; i++) {
    const empty = data[at];
    if (empty === undefined || empty > 1) throw new Error(`unreadable fade time at byte ${at}`);
    if (empty === 0) {
      slots.push(Number(data.readBigUInt64BE(at + 1)) / 1e6);
      at += 15;
    } else {
      slots.push(null);
      at += 7;
    }
  }
  const times = [...new Set(slots.slice(0, 6))];
  if (times.length > 1 || (times[0] ?? 0) > 3600) {
    throw new Error(`unexpected fade times ${slots.join(', ')} at byte ${nameEnd}`);
  }
  return times[0] ?? 0;
}

/**
 * Near the end of a cue is its start time on the cuelist's timeline (u32 microseconds) and, for a
 * follow cue, 13 bytes later the wait after the previous cue completed. The previous cue's start
 * and fade say what the start must be, which both finds the field and checks it.
 */
function readFollow(data: Buffer, from: number, to: number, previousEnd: number) {
  const expected = Math.round(previousEnd * 1e6);
  for (let at = from; at + 17 <= to; at++) {
    const start = data.readUInt32BE(at);
    const wait = data.readUInt32BE(at + 13);
    // Waits are whole hundredths of a second; anything else is a chance match.
    if (wait >= 10_000 && wait % 10_000 === 0 && Math.abs(start - wait - expected) <= 2) {
      return { followSec: wait / 1e6, startSec: start / 1e6 };
    }
  }
  return { followSec: null, startSec: previousEnd };
}

function readValue(data: Buffer, at: number, fixtures: FixtureNumbers): RawValue {
  const preset = data.toString('hex', at + 46, at + 50);
  return {
    fixture: fixtures.get(data.toString('hex', at + 28, at + 32)),
    value: data.readFloatBE(at + 33),
    code: data.toString('hex', at + 37, at + 39),
    instance: data.readUInt16BE(at + 39),
    preset: preset === '00000000' ? null : preset,
  };
}

/** Counted lists of 5-byte entries, each starting with a fixture id. */
function readLists(data: Buffer, at: number, fixtures: FixtureNumbers): number[][] {
  const lists: number[][] = [];
  for (;;) {
    const count = data.readUInt32BE(at);
    if (count < 1 || count > 200) break;
    const list: number[] = [];
    for (let i = 0; i < count; i++) {
      const entry = at + 4 + i * 5;
      const number = fixtures.get(data.toString('hex', entry, entry + 4));
      if (number === undefined) break;
      list.push(number);
    }
    if (list.length !== count) break;
    lists.push(list);
    at += 4 + count * 5;
  }
  return lists;
}

/**
 * The intensity a step's preset gives each fixture. After a `01 01 00 00 00 01` marker comes a
 * count and that many 14-byte entries: an object id, a float level and the feature code. The
 * first entry is a placeholder that belongs to no fixture. A step with nothing in it (the "off"
 * half of a blink) holds only the placeholder. Null when the preset is not laid out like that.
 */
function readLevels(data: Buffer, from: number, to: number, fixtures: FixtureNumbers) {
  const marker = data.indexOf(Buffer.from([1, 1, 0, 0, 0, 1]), from);
  if (marker < 0 || marker > from + 150 || marker + 10 > to) {
    return null;
  }
  const count = data.readUInt32BE(marker + 6);
  if (count < 1 || marker + 10 + count * 14 > to) {
    return null;
  }
  const levels = new Map<number, number>();
  for (let k = 0; k < count; k++) {
    const entry = marker + 10 + k * 14;
    const fixture = fixtures.get(data.toString('hex', entry, entry + 4));
    if (fixture !== undefined && data.toString('hex', entry + 8, entry + 10) === '0000') {
      levels.set(fixture, data.readFloatBE(entry + 4));
    }
  }
  return levels;
}

function nextAfter(sorted: number[], from: number, to: number, what: string): number {
  const found = sorted.find((p) => p >= from && p < to);
  if (found === undefined) throw new Error(`effect at byte ${from}: no ${what}`);
  return found;
}

function readEffect(
  data: Buffer,
  from: number,
  to: number,
  index: Index,
  fixtures: FixtureNumbers,
): VistaEffect {
  let name: string | null = null;
  for (let k = 5; k <= 8 && !name; k++) {
    const at = from + after('MultiFeatureEffect') + k;
    const length = data.readUInt32BE(at);
    if (length > 0 && length < 100 && length % 2 === 0) name = readString(data, at).text;
  }
  const kind = (['SwingEffect', 'WaveEffect', 'ColourEffect'] as const).find(
    (k) => within(index[k], from, to).length > 0,
  );
  const unknown: VistaEffect = {
    name,
    kind: 'unknown',
    bpm: 0,
    masterSize: 0,
    stagger: 0,
    playOrder: [],
    size: 0,
    backward: false,
    rate: 0,
    offset: 0,
    waveform: null,
    steps: [],
  };
  if (!kind) return unknown;
  const body = within(index[kind], from, to)[0] ?? from;

  const rate = nextAfter(index.EffectRateController, from, to, 'rate');
  const master = nextAfter(index.EffectSizeController, from, to, 'size');
  const phaser = nextAfter(index.EffectPhaser, from, to, 'phaser');
  const sequencer = nextAfter(index.FixtureEffectSequencer, from, to, 'sequence');
  let lists: number[][] = [];
  const start = sequencer + after('FixtureEffectSequencer');
  for (let at = start; at < start + 24 && lists.length === 0; at++) {
    lists = readLists(data, at, fixtures);
  }
  const playOrder = lists[1];
  if (!playOrder) return unknown; // reported by the import

  const effect: VistaEffect = {
    ...unknown,
    kind,
    bpm: data.readDoubleBE(rate + 48),
    masterSize: data.readDoubleBE(master + after('EffectSizeController') + 4),
    stagger: data.readDoubleBE(phaser + after('EffectPhaser')),
    playOrder,
  };
  if (kind === 'ColourEffect') return effect;

  const own = nextAfter(index.EffectSizeController, body, to, 'own size');
  const settings = own + after('EffectSizeController');
  Object.assign(effect, {
    size: data.readDoubleBE(settings + 4),
    backward: data[settings + 16] === 1,
    rate: data.readDoubleBE(settings + 17),
    offset: data.readDoubleBE(settings + 25),
  });

  if (kind === 'WaveEffect') {
    const waveform = (['Sine', 'Square', 'Sawtooth', 'Ramp'] as const).find(
      (w) => within(index[`${w}Waveform`], own, to).length > 0,
    );
    effect.waveform = waveform ?? null;
  } else {
    // Each step: its length in beats just before a nested `Preset`, which holds the level for
    // every fixture the effect runs on. A fixture the steps do not list is not affected, even
    // when the effect's own fixture lists name it.
    const presets = within(index.Preset, body, to);
    effect.steps = presets.map((preset, i) => ({
      beats: data.readDoubleBE(preset - 13),
      level: data.readFloatBE(preset + 69),
      levels: readLevels(data, preset, presets[i + 1] ?? to, fixtures),
    }));
  }
  return effect;
}

/**
 * A cue's name and where it ends. Some cues carry extra fields before the name, so it is found
 * from what follows it: a u32, then these eight bytes.
 */
function readCueName(data: Buffer, at: number): { text: string | null; end: number } {
  const simple = at + after('Cue') + 5;
  if (data.readUInt32BE(simple) === 0xffffffff) return { text: '', end: simple + 4 };
  const header = data.indexOf(Buffer.from('1fffffffffffffff', 'hex'), at + after('Cue'));
  if (header < 0 || header > at + 200) throw new Error(`no cue name at byte ${at}`);
  const end = header - 4;
  if (data.readUInt32BE(end - 4) === 0xffffffff) return { text: '', end };
  for (let start = end - 4; start >= at + after('Cue'); start -= 2) {
    if (data.readUInt32BE(start) === end - start - 4) return readString(data, start);
  }
  throw new Error(`unreadable cue name at byte ${at}`);
}

/** Every cuelist in file order, with its cues. `fixtures` maps internal ids to numbers. */
export function readCuelists(data: Buffer, fixtures: FixtureNumbers): VistaCuelist[] {
  const names = [
    'Clip',
    'Cue',
    'Step',
    'FeatureEvent',
    'MultiFeatureEffect',
    'SwingEffect',
    'WaveEffect',
    'ColourEffect',
    'EffectRateController',
    'EffectSizeController',
    'EffectPhaser',
    'FixtureEffectSequencer',
    'SineWaveform',
    'SquareWaveform',
    'SawtoothWaveform',
    'RampWaveform',
    'Preset',
  ] as const;
  const index = Object.fromEntries(names.map((name) => [name, positions(data, name)])) as Index;
  const marks = (['Clip', 'Cue', 'Step'] as const)
    .flatMap((type) => index[type].map((at) => ({ type, at })))
    .sort((a, b) => a.at - b.at);

  const cuelists: VistaCuelist[] = [];
  let list: VistaCuelist | null = null;
  let nextEvent = 0;
  let previousEnd = 0;
  marks.forEach(({ type, at }, i) => {
    if (type === 'Clip') {
      const name = readString(data, at + after('Clip') + 8).text ?? '';
      // Vista's own lists (group masters, the programmer and so on) are not read.
      const internal = / master$|^\*\*|^Stealth$|^Highlight Cuelist$/.test(name);
      list = internal ? null : { name, cues: [] };
      if (list) cuelists.push(list);
      previousEnd = 0;
      return;
    }
    if (type !== 'Cue' || !list) return;
    const end = marks[i + 1]?.at ?? data.length;
    const name = readCueName(data, at);

    while ((index.FeatureEvent[nextEvent] ?? Infinity) < at) nextEvent++;
    const values: RawValue[] = [];
    let lastEvent = name.end;
    for (let e = nextEvent; (index.FeatureEvent[e] ?? Infinity) < end; e++) {
      lastEvent = index.FeatureEvent[e] ?? end;
      values.push(readValue(data, lastEvent, fixtures));
    }

    const effectStarts = within(index.MultiFeatureEffect, at, end);
    const fadeSec = readFade(data, name.end);
    const follow = readFollow(data, lastEvent, end, previousEnd);
    previousEnd = follow.startSec + fadeSec;
    list.cues.push({
      name: name.text ?? '',
      values,
      fadeSec,
      followSec: follow.followSec,
      effects: effectStarts.map((from, k) =>
        readEffect(data, from, effectStarts[k + 1] ?? end, index, fixtures),
      ),
    });
  });
  return cuelists;
}

/** Preset object id (hex) to name, for the presets that have one. */
export function readPresetNames(data: Buffer): Map<string, string> {
  const names = new Map<string, string>();
  for (const at of positions(data, 'Preset')) {
    const id = data.toString('hex', at + after('Preset'), at + after('Preset') + 4);
    const length = data.readUInt32BE(at + after('Preset') + 8);
    if (length === 0 || length > 200 || length % 2 !== 0) continue;
    const name = readString(data, at + after('Preset') + 8).text;
    if (name && !names.has(id) && /^[\x20-\x7e]+$/.test(name)) names.set(id, name);
  }
  return names;
}
