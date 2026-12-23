import { attributeCategory, parseAttributeKey } from '../attributes.js';
import { attributeFamily } from '../schemas/index.js';
import type {
  AttributeValue,
  AttributeValues,
  EffectTemplate,
  Fixture,
  Group,
  LimitHit,
  LimitRule,
  MasterLimit,
} from '../schemas/index.js';
import { isEndedRef, presetRefValues } from './preset-link.js';
import type { PresetSource } from './preset-link.js';
import { resolveGroupFixtures } from './selection.js';

/**
 * Checking values against the venue's limits (docs/design/limits.md). Pure: the server keeps
 * values inside the limits with it, and the screens show the limits with it.
 */

/** Values closer than this are the same (a fader at 80% must not break an 80% limit). */
const EPSILON = 1e-6;

export interface AllowedRange {
  min: number;
  max: number;
}

/** A capability's level on an attribute of a fixture, 0..1 (`undefined`: not known). */
export type LevelOf = (
  fixtureId: string,
  key: string,
  value: Extract<AttributeValue, { kind: 'capability' }>,
) => number | undefined;

export interface LimitSetInput {
  rules: readonly LimitRule[];
  fixtures: readonly Pick<Fixture, 'id' | 'tags'>[];
  groups: readonly Group[];
}

const rangeOf = (rule: LimitRule): AllowedRange => ({
  min: rule.constraint.min ?? 0,
  max: rule.constraint.max ?? 1,
});

/** Is `level` past the rule's range? */
export const breaks = (range: AllowedRange, level: number): boolean =>
  level < range.min - EPSILON || level > range.max + EPSILON;

const overlap = (a: AllowedRange, b: AllowedRange): AllowedRange => ({
  min: Math.max(a.min, b.min),
  max: Math.min(a.max, b.max),
});

const isEmpty = (range: AllowedRange): boolean => range.min > range.max + EPSILON;

export const intoRange = (range: AllowedRange, level: number): number =>
  Math.min(range.max, Math.max(range.min, level));

/** Does the rule cover an attribute (a name or a key with a cell)? */
export function coversAttribute(rule: Pick<LimitRule, 'attributes'>, key: string): boolean {
  const { attribute } = parseAttributeKey(key);
  return typeof rule.attributes === 'string'
    ? attributeFamily(attribute) === rule.attributes
    : rule.attributes.includes(attribute);
}

/** The enabled rules, looked up by fixture. Build one when rules, fixtures or groups change. */
export class LimitSet {
  readonly #byFixture = new Map<string, LimitRule[]>();

  constructor(input: LimitSetInput) {
    for (const rule of input.rules) {
      if (!rule.enabled) continue;
      for (const id of limitFixtures(rule, input)) {
        const list = this.#byFixture.get(id);
        if (list) list.push(rule);
        else this.#byFixture.set(id, [rule]);
      }
    }
  }

  get isEmpty(): boolean {
    return this.#byFixture.size === 0;
  }

  covers(fixtureId: string): boolean {
    return this.#byFixture.has(fixtureId);
  }

  allRulesFor(fixtureId: string): readonly LimitRule[] {
    return this.#byFixture.get(fixtureId) ?? [];
  }

  rulesFor(fixtureId: string, key: string): LimitRule[] {
    return this.allRulesFor(fixtureId).filter((rule) => coversAttribute(rule, key));
  }

  /**
   * What the `restrict` rules allow on an attribute together, or `null` when none covers it.
   * `highlight` leaves out the rules highlight need not obey.
   */
  allowed(fixtureId: string, key: string, highlight = false): AllowedRange | null {
    let range: AllowedRange | null = null;
    for (const rule of this.rulesFor(fixtureId, key)) {
      if (rule.mode !== 'restrict' || (highlight && !rule.highlightObeys)) continue;
      range = range ? overlap(range, rangeOf(rule)) : rangeOf(rule);
    }
    return range;
  }
}

/** The fixtures a rule covers. */
export function limitFixtures(
  rule: Pick<LimitRule, 'applyTo'>,
  rig: Pick<LimitSetInput, 'fixtures' | 'groups'>,
): Set<string> {
  const { fixtureIds, groupIds, tags } = rule.applyTo;
  const known = new Set(rig.fixtures.map((f) => f.id as string));
  const out = new Set<string>(fixtureIds.filter((id) => known.has(id)));
  for (const id of groupIds) {
    for (const member of resolveGroupFixtures(id, rig.groups)) {
      if (known.has(member)) out.add(member);
    }
  }
  if (tags.length > 0) {
    for (const f of rig.fixtures) if (f.tags?.some((tag) => tags.includes(tag))) out.add(f.id);
  }
  return out;
}

/**
 * The rule that cannot be met together with `rule` on some fixture they share, if any (0–30% and
 * 50–100% on the same dimmer). Only `restrict` rules can clash.
 */
export function clashingRule(
  rule: LimitRule,
  others: readonly LimitRule[],
  rig: Pick<LimitSetInput, 'fixtures' | 'groups'>,
): LimitRule | null {
  if (!rule.enabled || rule.mode !== 'restrict') return null;
  const mine = limitFixtures(rule, rig);
  for (const other of others) {
    if (other.id === rule.id || !other.enabled || other.mode !== 'restrict') continue;
    if (!isEmpty(overlap(rangeOf(rule), rangeOf(other)))) continue;
    if (!sharesAttribute(rule, other)) continue;
    if ([...limitFixtures(other, rig)].some((id) => mine.has(id))) return other;
  }
  return null;
}

function sharesAttribute(a: LimitRule, b: LimitRule): boolean {
  if (typeof a.attributes === 'string') {
    return typeof b.attributes === 'string'
      ? a.attributes === b.attributes
      : b.attributes.some((name) => coversAttribute(a, name));
  }
  return a.attributes.some((name) => coversAttribute(b, name));
}

/** A value on a fixture and, when a preset gives it, which one. */
interface ShownValue {
  value: AttributeValue;
  presetId?: string;
}

/** What a fixture's values come to: preset references resolved, its own values on top. */
function shownValues(
  fixtureId: string,
  values: AttributeValues,
  source: PresetSource,
): Map<string, ShownValue> {
  const out = new Map<string, ShownValue>();
  for (const value of Object.values(values)) {
    if (value.kind !== 'preset' || isEndedRef(value)) continue;
    for (const [key, given] of Object.entries(presetRefValues(value, fixtureId, source))) {
      out.set(key, { value: given, presetId: value.presetId });
    }
  }
  for (const [key, value] of Object.entries(values)) {
    if (value.kind !== 'preset') out.set(key, { value });
  }
  return out;
}

function levelOfValue(
  fixtureId: string,
  key: string,
  value: AttributeValue,
  levelOf: LevelOf,
): number | undefined {
  if (value.kind === 'raw') return value.value;
  return value.kind === 'capability' ? levelOf(fixtureId, key, value) : undefined;
}

export interface LimitBreach {
  rule: LimitRule;
  fixtureId: string;
  /** The attribute key, with its cell. */
  key: string;
  level: number;
  /** The nearest level every `restrict` rule and this one allow. */
  allowed: number;
  presetId?: string;
}

/** Every value of a fixture that breaks a rule (the Compliance page), one entry per rule. */
export function findBreaches(
  limits: LimitSet,
  fixtureId: string,
  values: AttributeValues,
  source: PresetSource,
  levelOf: LevelOf,
): LimitBreach[] {
  if (!limits.covers(fixtureId)) return [];
  const out: LimitBreach[] = [];
  for (const [key, { value, presetId }] of shownValues(fixtureId, values, source)) {
    const level = levelOfValue(fixtureId, key, value, levelOf);
    if (level === undefined) continue;
    const together = limits.allowed(fixtureId, key);
    for (const rule of limits.rulesFor(fixtureId, key)) {
      const range = rangeOf(rule);
      if (!breaks(range, level)) continue;
      const joint = together ? overlap(range, together) : range;
      out.push({
        rule,
        fixtureId,
        key,
        level,
        allowed: intoRange(isEmpty(joint) ? range : joint, level),
        ...(presetId !== undefined ? { presetId } : {}),
      });
    }
  }
  return out;
}

const hitOf = (breach: LimitBreach, outcome: LimitHit['outcome']): LimitHit => ({
  ruleId: breach.rule.id,
  ruleName: breach.rule.name,
  ...(breach.rule.notes ? { notes: breach.rule.notes } : {}),
  outcome,
  fixtureId: breach.fixtureId,
  attribute: breach.key,
  asked: breach.level,
  allowed: breach.allowed,
  ...(breach.presetId !== undefined ? { presetId: breach.presetId } : {}),
});

export interface EnforceInput {
  fixtureId: string;
  /** The fixture's values as they would be after the change. */
  next: AttributeValues;
  /** As they were: a value that was already there is left alone (it is on the Compliance page). */
  before: AttributeValues;
  source: PresetSource;
  levelOf: LevelOf;
  /** An admin: nothing is changed, what goes past a limit is noted. */
  exempt: boolean;
}

/**
 * Hold a change to one fixture inside the limits. `set` has the values to write on top of `next`
 * (raw levels; one that a preset gave unlinks the fixture from it for that kind of value).
 */
export function enforceLimits(
  limits: LimitSet,
  input: EnforceInput,
): { set: AttributeValues; hits: LimitHit[] } {
  const set: AttributeValues = {};
  const hits: LimitHit[] = [];
  const { fixtureId, source, levelOf } = input;
  const breaches = findBreaches(limits, fixtureId, input.next, source, levelOf);
  if (breaches.length === 0) return { set, hits };
  const before = shownValues(fixtureId, input.before, source);
  for (const breach of breaches) {
    const was = before.get(breach.key);
    const level = was && levelOfValue(fixtureId, breach.key, was.value, levelOf);
    if (level !== undefined && Math.abs(level - breach.level) <= EPSILON) continue;
    if (input.exempt) hits.push(hitOf(breach, 'override'));
    else if (breach.rule.mode === 'report') hits.push(hitOf(breach, 'reported'));
    else {
      hits.push(hitOf(breach, 'clamped'));
      set[breach.key] = { kind: 'raw', value: breach.allowed };
    }
  }
  return { set, hits };
}

/** The attribute names or families an effect drives, as far as a limit is concerned. */
function effectTouches(fx: Pick<EffectTemplate, 'kind' | 'attributes'>, rule: LimitRule): boolean {
  if (fx.kind === 'color-chase') return false;
  if (fx.kind === 'position-shape')
    return coversAttribute(rule, 'Pan') || coversAttribute(rule, 'Tilt');
  if (typeof fx.attributes !== 'string') {
    return fx.attributes.some((name) => coversAttribute(rule, name));
  }
  return typeof rule.attributes === 'string'
    ? rule.attributes === fx.attributes
    : rule.attributes.some((name) => attributeCategory(name) === fx.attributes);
}

/**
 * How far an effect swings, when that is known: an absolute waveform or spatial effect goes from
 * `offset` to `offset + size`. Anything else depends on the values under it.
 */
export function effectSwing(
  fx: Pick<EffectTemplate, 'kind' | 'mode' | 'offset' | 'size'>,
): AllowedRange | null {
  if ((fx.kind !== 'waveform' && fx.kind !== 'spatial') || fx.mode !== 'absolute') return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return { min: clamp(fx.offset), max: clamp(fx.offset + fx.size) };
}

export interface EffectCheck {
  /** Rules the swing breaks, with the end that does. */
  breaches: LimitBreach[];
  /** Rules on attributes the effect drives, whose effect cannot be worked out. */
  unchecked: LimitRule[];
}

/** An effect against the rules of the fixtures it runs on. */
export function checkEffect(
  limits: LimitSet,
  fx: Pick<EffectTemplate, 'kind' | 'mode' | 'offset' | 'size' | 'attributes'>,
  fixtureIds: Iterable<string>,
): EffectCheck {
  const swing = effectSwing(fx);
  const breaches = new Map<string, LimitBreach>();
  const unchecked = new Map<string, LimitRule>();
  const probe = typeof fx.attributes === 'string' ? PROBES[fx.attributes] : fx.attributes[0];
  for (const fixtureId of fixtureIds) {
    for (const rule of limits.allRulesFor(fixtureId)) {
      if (breaches.has(rule.id) || unchecked.has(rule.id) || !effectTouches(fx, rule)) continue;
      if (!swing) {
        unchecked.set(rule.id, rule);
        continue;
      }
      const range = rangeOf(rule);
      const level = breaks(range, swing.max) && swing.max > range.max ? swing.max : swing.min;
      if (!breaks(range, level)) continue;
      breaches.set(rule.id, {
        rule,
        fixtureId,
        key: probe ?? 'Dimmer',
        level,
        allowed: intoRange(range, level),
      });
    }
  }
  return { breaches: [...breaches.values()], unchecked: [...unchecked.values()] };
}

/** A name to show for an effect that drives a whole category. */
const PROBES: Readonly<Record<string, string>> = { Intensity: 'Dimmer', Position: 'Pan' };

export interface EnforcedEffect<T> {
  /** The effect to store, or `null` when no swing fits every fixture it runs on. */
  effect: T | null;
  hits: LimitHit[];
}

/** Hold an effect's swing inside the limits of all fixtures it runs on. */
export function enforceEffectLimits<
  T extends Pick<EffectTemplate, 'kind' | 'mode' | 'offset' | 'size' | 'attributes'>,
>(limits: LimitSet, fx: T, fixtureIds: readonly string[], exempt: boolean): EnforcedEffect<T> {
  const { breaches } = checkEffect(limits, fx, fixtureIds);
  const swing = effectSwing(fx);
  if (breaches.length === 0 || !swing) return { effect: fx, hits: [] };
  const outcome = (rule: LimitRule) =>
    exempt ? 'override' : rule.mode === 'report' ? 'reported' : 'clamped';
  const hits = breaches.map((breach) => hitOf(breach, outcome(breach.rule)));
  if (exempt || breaches.every((b) => b.rule.mode === 'report')) return { effect: fx, hits };
  let range: AllowedRange = { min: 0, max: 1 };
  for (const fixtureId of fixtureIds) {
    for (const rule of limits.allRulesFor(fixtureId)) {
      if (rule.mode === 'restrict' && effectTouches(fx, rule))
        range = overlap(range, rangeOf(rule));
    }
  }
  if (isEmpty(range)) {
    return {
      effect: null,
      hits: hits.map((hit) => (hit.outcome === 'clamped' ? { ...hit, outcome: 'refused' } : hit)),
    };
  }
  const min = intoRange(range, swing.min);
  const max = intoRange(range, swing.max);
  return { effect: { ...fx, offset: min, size: max - min }, hits };
}

/** A master level against its limit: the level to set, and what to say about it. */
export function enforceMasterLimit(
  limit: MasterLimit | undefined,
  name: string,
  level: number,
  exempt: boolean,
): { level: number; hits: LimitHit[] } {
  const range = { min: limit?.min ?? 0, max: limit?.max ?? 1 };
  if (!limit || !breaks(range, level)) return { level, hits: [] };
  const allowed = intoRange(range, level);
  const outcome = exempt ? 'override' : limit.mode === 'report' ? 'reported' : 'clamped';
  return {
    level: outcome === 'clamped' ? allowed : level,
    hits: [
      {
        ruleId: limit.id,
        ruleName: name,
        outcome,
        fixtureId: '',
        attribute: 'Master',
        asked: level,
        allowed,
      },
    ],
  };
}
