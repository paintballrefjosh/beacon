import { formatAttributeKey, parseAttributeKey } from '../attributes.js';
import { attributeFamily } from '../schemas/index.js';
import type {
  AttributeValues,
  ColorIntent,
  EffectInstance,
  EffectTemplate,
  FixtureValues,
  Group,
  LimitHit,
  LimitRule,
  Preset,
} from '../schemas/index.js';
import { hexToLinear } from './color.js';
import { expandPresetEffects, presetRefFixtures, presetRefsOf } from './fx-compile.js';
import { stepCount } from './fx-eval.js';
import {
  breachName,
  colorsOfValues,
  isAllowedColor,
  isForbidden,
  levelsOfValues,
  nearestAllowed,
} from './limit-rig.js';
import type { CellColor, LimitRig } from './limit-rig.js';
import {
  breaks,
  coversAttribute,
  hitOf,
  intoRange,
  isColors,
  isEmpty,
  isRange,
  overlap,
  plainValues,
  rangeOf,
} from './limits.js';
import type { AllowedRange, LimitSet } from './limits.js';
import type { PresetSource } from './preset-link.js';
import { resolveCuelistEffects, resolveCuelistValues } from './resolve.js';
import type { ResolvableCuelist } from './resolve.js';
import { resolveGroupFixtures } from './selection.js';

/**
 * Effects against the venue's limits (docs/design/limits.md §3.2). An effect is worked out for each
 * fixture it runs on: the levels it swings between, the colors and the functions it passes. Each
 * effect is looked at by itself, over what the cue or Live gives. Pure, like limits.ts.
 */

/** The parts of an effect that say what it does to a fixture. */
export type LimitedEffect = Pick<
  EffectTemplate,
  'kind' | 'mode' | 'offset' | 'size' | 'attributes' | 'waveform' | 'shape' | 'duty' | 'colors'
>;

export interface EffectSubject {
  rig: LimitRig;
  /** Set when a preset gives the effect. Without a category, the preset itself is being checked. */
  preset?: { approved: boolean; category?: string };
  /**
   * What a fixture is set to under the effect, presets written out. A relative effect swings
   * around it, and an effect on some color channels leaves the others at it.
   */
  under?: (fixtureId: string) => AttributeValues | undefined;
}

export interface EffectBreach {
  rule: LimitRule;
  fixtureIds: string[];
  key: string;
  /** Ranges: the lowest and highest level reached, the end that is past the limit, and its limit. */
  low?: number;
  high?: number;
  level?: number;
  allowed?: number;
  /** Otherwise the colors or functions that are not allowed. */
  found?: string[];
}

export interface EffectCheck {
  /** One entry per rule the effect goes past. */
  breaches: EffectBreach[];
  /** Rules it may go past: what it swings around is not known. */
  unchecked: { rule: LimitRule; fixtureIds: string[] }[];
}

/** The fixtures an effect names. */
export const effectFixtures = (
  fx: Pick<EffectTemplate, 'targets'>,
  groups: readonly Group[],
): string[] => [
  ...new Set([
    ...(fx.targets.groupId ? resolveGroupFixtures(fx.targets.groupId, groups) : []),
    ...(fx.targets.fixtureIds ?? []),
  ]),
];

export interface RunningEffect {
  effect: EffectInstance;
  /** The preset that gives it. */
  presetId?: string;
}

/** The effects that run with some values: those of the presets in them, and `own`. */
export function runningEffects(
  values: FixtureValues,
  own: readonly EffectInstance[],
  presets: ReadonlyMap<string, Preset>,
): RunningEffect[] {
  const refs = presetRefsOf(values);
  const given =
    refs.size === 0 ? [] : expandPresetEffects(refs, { presets }, presetRefFixtures(values));
  return [
    ...own.map((effect) => ({ effect })),
    ...given.map(({ effect, presetId }) => ({ effect, presetId })),
  ];
}

export interface CueEffect extends RunningEffect {
  /** An earlier cue started it; this one changes what it swings around. */
  tracked?: boolean;
}

/**
 * The effects to check for each cue of a list, and what is under them there: its own, those of its
 * presets, and relative ones it tracks whose fixtures it sets to something else.
 */
export function effectsInCues(
  list: ResolvableCuelist,
  source: PresetSource,
  groups: readonly Group[],
  presets: ReadonlyMap<string, Preset>,
): (index: number) => {
  effects: CueEffect[];
  under: (fixtureId: string) => AttributeValues;
} {
  let looks: Record<string, AttributeValues>[] | null = null;
  let running: EffectInstance[][] | null = null;
  return (index) => {
    looks ??= resolveCuelistValues(list, source);
    running ??= resolveCuelistEffects(list);
    const cue = list.cues[index];
    const look = looks[index] ?? {};
    const values = (cue?.values ?? {}) as Record<string, AttributeValues | undefined>;
    const effects: CueEffect[] = runningEffects(
      values as FixtureValues,
      cue?.effects ?? [],
      presets,
    );
    const own = new Set(effects.map(({ effect }) => effect.id));
    for (const fx of runningEffects(look, running[index] ?? [], presets)) {
      if (fx.effect.mode !== 'relative' || own.has(fx.effect.id)) continue;
      if (effectFixtures(fx.effect, groups).some((id) => values[id])) {
        effects.push({ ...fx, tracked: true });
      }
    }
    return { effects, under: (id) => plainValues(look[id] ?? {}, id, source) };
  };
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** A smooth wave is looked at this many times on its way (colors). */
const SAMPLES = 8;

/** The points (0..1) of its swing an effect stops at, or `null` when it goes through all of them. */
function stops(fx: LimitedEffect, attribute: string): number[] | null {
  if (fx.kind === 'position-shape') {
    const still = fx.shape === 'panWave' ? 'Tilt' : fx.shape === 'tiltWave' ? 'Pan' : null;
    return attribute === still ? [0.5] : null;
  }
  if (fx.waveform === 'square') return [0, 1];
  if (fx.waveform !== 'step') return null;
  const n = stepCount(fx.duty ?? 0.5);
  return Array.from({ length: n }, (_, i) => i / (n - 1));
}

const levelAt = (fx: LimitedEffect, point: number, base: number): number =>
  clamp01(
    fx.mode === 'relative'
      ? base + fx.offset + fx.size * (point - 0.5)
      : fx.offset + fx.size * point,
  );

/** What an effect does to one fixture. */
class OnFixture {
  readonly #fx: LimitedEffect;
  readonly #rig: LimitRig;
  readonly #under: EffectSubject['under'];
  readonly #id: string;
  readonly keys: readonly string[];
  /** Chase: the channels of each of its colors. */
  readonly #steps: readonly Record<string, number>[];
  #base: Record<string, number> | null = null;

  constructor(fx: LimitedEffect, fixtureId: string, subject: EffectSubject) {
    this.#fx = fx;
    this.#rig = subject.rig;
    this.#under = subject.under;
    this.#id = fixtureId;
    this.#steps =
      fx.kind === 'color-chase'
        ? (fx.colors ?? []).map((color) =>
            levelsOfValues(fixtureId, { Color: { kind: 'color', color } }, subject.rig),
          )
        : [];
    this.keys =
      fx.kind === 'color-chase'
        ? [...new Set(this.#steps.flatMap((step) => Object.keys(step)))]
        : subject.rig.drivenKeys(
            fixtureId,
            fx.kind === 'position-shape' ? ['Pan', 'Tilt'] : fx.attributes,
          );
  }

  /** The level a channel is at without the effect, if that is known. */
  base(key: string): number | undefined {
    this.#base ??= levelsOfValues(this.#id, this.#under?.(this.#id) ?? {}, this.#rig);
    return this.#base[key] ?? this.#base[parseAttributeKey(key).attribute];
  }

  /** How far a channel swings, or `null` when that is not known. */
  swing(key: string): AllowedRange | null {
    const base = this.#fx.mode === 'relative' ? this.base(key) : 0;
    if (base === undefined) return null;
    const points = stops(this.#fx, parseAttributeKey(key).attribute) ?? [0, 1];
    const at = (point: number) => levelAt(this.#fx, point, base);
    return { min: at(Math.min(...points)), max: at(Math.max(...points)) };
  }

  /** The functions a channel comes to. `sure`: false when they are only possible. */
  functions(key: string) {
    if (this.#fx.kind === 'color-chase') {
      const found = this.#steps.flatMap((step) => {
        const level = step[key];
        return level === undefined ? [] : this.#rig.functionsBetween(this.#id, key, level, level);
      });
      return { sure: true, found };
    }
    const swing = this.swing(key);
    if (!swing) return { sure: false, found: this.#rig.functionsBetween(this.#id, key, 0, 1) };
    const points = stops(this.#fx, parseAttributeKey(key).attribute);
    const base = this.base(key) ?? 0;
    const found = points
      ? points.flatMap((point) => {
          const level = levelAt(this.#fx, point, base);
          return this.#rig.functionsBetween(this.#id, key, level, level);
        })
      : this.#rig.functionsBetween(this.#id, key, swing.min, swing.max);
    return { sure: true, found };
  }

  /** The colors it makes, `null` when that is not known. */
  colors(): CellColor[] | null {
    if (this.#fx.kind === 'color-chase') {
      return this.#steps.flatMap((step) => colorsOfValues(this.#id, asRaw(step), this.#rig));
    }
    const driven = new Set(this.keys);
    const out: CellColor[] = [];
    for (const { cell, emitters, cmy } of this.#rig.colorModel(this.#id).cells) {
      const keys = [...(emitters.size > 0 ? emitters : cmy)].map((name) =>
        formatAttributeKey(name, cell),
      );
      const moving = keys.filter((key) => driven.has(key));
      if (moving.length === 0) continue;
      // Every channel gets random levels of its own: any mix can come up.
      if (this.#fx.waveform === 'random' && moving.length > 1) return null;
      const rest: Record<string, number> = {};
      for (const key of keys) {
        if (this.#fx.mode === 'absolute' && driven.has(key)) continue;
        const base = this.base(key);
        if (base === undefined) return null;
        rest[key] = base;
      }
      const points =
        stops(this.#fx, '') ?? Array.from({ length: SAMPLES + 1 }, (_, i) => i / SAMPLES);
      for (const point of points) {
        const levels = { ...rest };
        for (const key of moving) levels[key] = levelAt(this.#fx, point, rest[key] ?? 0);
        out.push(...colorsOfValues(this.#id, asRaw(levels), this.#rig));
      }
    }
    return out;
  }
}

const asRaw = (levels: Readonly<Record<string, number>>): AttributeValues =>
  Object.fromEntries(
    Object.entries(levels).map(([key, value]) => [key, { kind: 'raw' as const, value }]),
  );

/** May this preset's effect go past the rule? */
const passes = (rule: LimitRule, { preset }: EffectSubject): boolean =>
  rule.approvedPresetsMayExceed && preset?.approved === true;

/** An effect against the rules of the fixtures it runs on. */
export function checkEffect(
  limits: LimitSet,
  fx: LimitedEffect,
  fixtureIds: Iterable<string>,
  subject: EffectSubject,
): EffectCheck {
  const breaches = new Map<string, EffectBreach>();
  const unchecked = new Map<string, EffectCheck['unchecked'][number]>();
  for (const fixtureId of fixtureIds) {
    const rules = limits.allRulesFor(fixtureId).filter((rule) => !passes(rule, subject));
    if (rules.length === 0) continue;
    const on = new OnFixture(fx, fixtureId, subject);
    if (on.keys.length === 0) continue;
    const past = (rule: LimitRule, key: string, found?: string): EffectBreach => {
      let breach = breaches.get(rule.id);
      if (!breach) breaches.set(rule.id, (breach = { rule, fixtureIds: [], key }));
      if (breach.fixtureIds.at(-1) !== fixtureId) breach.fixtureIds.push(fixtureId);
      if (found !== undefined) {
        breach.found ??= [];
        if (!breach.found.includes(found)) breach.found.push(found);
      }
      return breach;
    };
    const unknown = (rule: LimitRule) => {
      const item = unchecked.get(rule.id) ?? { rule, fixtureIds: [] };
      unchecked.set(rule.id, item);
      if (item.fixtureIds.at(-1) !== fixtureId) item.fixtureIds.push(fixtureId);
    };
    for (const rule of rules) {
      const { constraint } = rule;
      if (isColors(rule)) {
        if (!on.keys.some((key) => attributeFamily(parseAttributeKey(key).attribute) === 'Color')) {
          continue;
        }
        const colors = on.colors();
        if (!colors) unknown(rule);
        for (const color of colors ?? []) {
          if (!isAllowedColor(rule.constraint, color, fixtureId, subject.rig)) {
            past(rule, 'Color', breachName(rule.constraint, color));
          }
        }
        continue;
      }
      for (const key of on.keys) {
        if (!coversAttribute(rule, key)) continue;
        if (isRange(rule)) {
          const swing = on.swing(key);
          if (!swing) {
            unknown(rule);
            continue;
          }
          const range = rangeOf(rule);
          const high = breaks(range, swing.max) && swing.max > range.max;
          const level = high ? swing.max : swing.min;
          if (!breaks(range, level)) continue;
          const breach = past(rule, key);
          breach.low = Math.min(breach.low ?? 1, swing.min);
          breach.high = Math.max(breach.high ?? 0, swing.max);
          const allowed = intoRange(range, level);
          if (Math.abs(level - allowed) > Math.abs((breach.level ?? 0) - (breach.allowed ?? 0))) {
            breach.level = level;
            breach.allowed = allowed;
          }
        } else if (constraint.kind === 'capabilities') {
          const { sure, found } = on.functions(key);
          for (const f of found) {
            if (!isForbidden(f, constraint.forbidden)) continue;
            if (sure) past(rule, key, f.name);
            else unknown(rule);
          }
        } else if (constraint.kind === 'presetsOnly') {
          const { preset } = subject;
          const fits =
            preset &&
            (preset.category === undefined ||
              !constraint.categories ||
              constraint.categories.includes(preset.category));
          if (!fits) past(rule, key, parseAttributeKey(key).attribute);
        }
      }
    }
  }
  for (const id of breaches.keys()) unchecked.delete(id);
  return { breaches: [...breaches.values()], unchecked: [...unchecked.values()] };
}

/** Is a breach no worse than one that was there before the change? */
const wasThere = (breach: EffectBreach, before: readonly EffectBreach[]): boolean =>
  before.some(
    (old) =>
      old.rule.id === breach.rule.id &&
      breach.fixtureIds.every((id) => old.fixtureIds.includes(id)) &&
      (breach.found ?? []).every((found) => old.found?.includes(found)) &&
      (breach.low ?? 0) >= (old.low ?? 0) - 1e-6 &&
      (breach.high ?? 0) <= (old.high ?? 0) + 1e-6,
  );

export interface EnforceEffectOptions extends EffectSubject {
  exempt: boolean;
  /** Set right what can be (the Fix button): colors of a chase become the nearest allowed ones. */
  fix?: boolean;
  /** The effect as it was: what already went past a limit may stay. */
  before?: LimitedEffect | undefined;
}

export interface EnforcedEffect<T> {
  /** The effect to store, or `null` when it cannot be held inside the limits. */
  effect: T | null;
  hits: LimitHit[];
}

/** One entry per fixture, so that a message can say how many lights it is about. */
const hitsOf = (breach: EffectBreach, outcome: LimitHit['outcome']): LimitHit[] =>
  breach.fixtureIds.map((fixtureId) => {
    const { rule, key, level, allowed, found } = breach;
    return hitOf(
      {
        rule,
        fixtureId,
        key,
        ...(level !== undefined ? { level } : {}),
        ...(allowed !== undefined ? { allowed } : {}),
        ...(found ? { found: found.join(', ') } : {}),
      },
      outcome,
    );
  });

/**
 * Hold an effect inside the limits of all fixtures it runs on: a swing becomes smaller. A color, a
 * function or a hand-made effect that is not allowed has nothing to become, so the effect is refused.
 */
export function enforceEffectLimits<T extends LimitedEffect>(
  limits: LimitSet,
  fx: T,
  fixtureIds: readonly string[],
  options: EnforceEffectOptions,
): EnforcedEffect<T> {
  const { breaches: all } = checkEffect(limits, fx, fixtureIds, options);
  if (all.length === 0) return { effect: fx, hits: [] };
  const before = options.before
    ? checkEffect(limits, options.before, fixtureIds, options).breaches
    : [];
  const breaches = all.filter((breach) => !wasThere(breach, before));
  const hits = (outcome: LimitHit['outcome']) =>
    breaches.flatMap((breach) =>
      hitsOf(
        breach,
        options.exempt ? 'override' : breach.rule.mode === 'report' ? 'reported' : outcome,
      ),
    );
  const held = options.exempt ? [] : breaches.filter((b) => b.rule.mode === 'restrict');
  if (held.length === 0) return { effect: fx, hits: hits('reported') };
  let effect = fx;
  if (held.some((b) => !isRange(b.rule))) {
    if (!options.fix) return { effect: null, hits: hits('refused') };
    effect = withAllowedColors(limits, fx, fixtureIds, options);
  }
  if (held.some((b) => isRange(b.rule))) {
    const smaller = intoSwing(limits, effect, fixtureIds, options);
    if (!smaller && !options.fix) return { effect: null, hits: hits('refused') };
    effect = smaller ?? effect;
  }
  return { effect, hits: effect === fx ? [] : hits('clamped') };
}

/** The effect with a swing that stays inside every range, or `null` when there is none. */
function intoSwing<T extends LimitedEffect>(
  limits: LimitSet,
  fx: T,
  fixtureIds: readonly string[],
  subject: EffectSubject,
): T | null {
  const relative = fx.mode === 'relative';
  // Around its middle for a relative effect, whose ends may go past what a channel can do.
  let range: AllowedRange = relative ? { min: -Infinity, max: Infinity } : { min: 0, max: 1 };
  for (const fixtureId of fixtureIds) {
    const rules = limits
      .allRulesFor(fixtureId)
      .filter(isRange)
      .filter((rule) => rule.mode === 'restrict' && !passes(rule, subject));
    if (rules.length === 0) continue;
    const on = new OnFixture(fx, fixtureId, subject);
    for (const key of on.keys) {
      for (const rule of rules) {
        if (!coversAttribute(rule, key)) continue;
        const own = rangeOf(rule);
        const base = relative ? on.base(key) : 0;
        if (base === undefined) continue;
        range = overlap(range, {
          min: relative && own.min <= 0 ? -Infinity : own.min - base,
          max: relative && own.max >= 1 ? Infinity : own.max - base,
        });
      }
    }
  }
  if (isEmpty(range)) return null;
  const start = relative ? fx.offset - fx.size / 2 : clamp01(fx.offset);
  const end = relative ? fx.offset + fx.size / 2 : clamp01(fx.offset + fx.size);
  const min = intoRange(range, start);
  const max = Math.max(min, intoRange(range, end));
  return { ...fx, offset: relative ? (min + max) / 2 : min, size: max - min };
}

/** A chase whose colors are the nearest ones every fixture it runs on may have. */
function withAllowedColors<T extends LimitedEffect>(
  limits: LimitSet,
  fx: T,
  fixtureIds: readonly string[],
  subject: EffectSubject,
): T {
  if (fx.kind !== 'color-chase' || !fx.colors) return fx;
  const rules = [
    ...new Set(
      fixtureIds.flatMap((id) => limits.colorRules(id).filter((rule) => !passes(rule, subject))),
    ),
  ];
  let changed = false;
  const colors = fx.colors.map((color): ColorIntent => {
    const alone = { ...fx, colors: [color] };
    const { breaches } = checkEffect(limits, alone, fixtureIds, subject);
    if (!breaches.some((b) => isColors(b.rule) && b.rule.mode === 'restrict')) return color;
    const level = Math.max(color.r, color.g, color.b);
    if (level === 0) return color;
    const rgb = [color.r / level, color.g / level, color.b / level] as const;
    const nearest = nearestAllowed(
      rules.map((rule) => rule.constraint),
      { cell: undefined, rgb, level },
    );
    if (!nearest) return color;
    changed = true;
    const linear = hexToLinear(nearest.hex);
    const top = Math.max(...linear, 1e-6);
    const [r, g, b] = linear.map((v) => (v / top) * level) as [number, number, number];
    return { ...color, r, g, b };
  });
  return changed ? { ...fx, colors } : fx;
}
