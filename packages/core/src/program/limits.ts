import { attributeCategory, parseAttributeKey } from '../attributes.js';
import { attributeFamily } from '../schemas/index.js';
import type {
  AttributeValue,
  AttributeValues,
  EffectTemplate,
  Fixture,
  Group,
  LimitHit,
  LimitKind,
  LimitRule,
  MasterLimit,
} from '../schemas/index.js';
import {
  channelsForColor,
  colorsMeet,
  colorsOfValues,
  hexOf,
  isAllowedColor,
  isForbidden,
  nearestAllowed,
} from './limit-rig.js';
import type { CellColor, LimitRig } from './limit-rig.js';
import { isEndedRef, presetRefValues, valueFamily } from './preset-link.js';
import type { PresetSource } from './preset-link.js';
import { lookToValues, resolveCuelist } from './resolve.js';
import type { ResolvableCuelist, ResolvedCuelist } from './resolve.js';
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

type RangeRule = LimitRule & { constraint: { kind: 'range' } };
type ColorsRule = LimitRule & { constraint: { kind: 'colors' } };

const isRange = (rule: LimitRule): rule is RangeRule => rule.constraint.kind === 'range';
const isColors = (rule: LimitRule): rule is ColorsRule => rule.constraint.kind === 'colors';

export interface LimitSetInput {
  rules: readonly LimitRule[];
  fixtures: readonly Pick<Fixture, 'id' | 'tags'>[];
  groups: readonly Group[];
}

const rangeOf = (rule: RangeRule): AllowedRange => ({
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
  if (rule.attributes === 'All') return true;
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
   * The range the `restrict` rules allow on an attribute together, or `null` when none does.
   * `highlight` leaves out the rules highlight need not obey.
   */
  allowed(fixtureId: string, key: string, highlight = false): AllowedRange | null {
    let range: AllowedRange | null = null;
    for (const rule of this.rulesFor(fixtureId, key)) {
      if (!isRange(rule) || rule.mode !== 'restrict') continue;
      if (highlight && !rule.highlightObeys) continue;
      range = range ? overlap(range, rangeOf(rule)) : rangeOf(rule);
    }
    return range;
  }

  /** The `restrict` rules of one kind that hold an attribute. */
  holding<K extends LimitKind>(
    fixtureId: string,
    key: string,
    kind: K,
  ): (LimitRule & { constraint: { kind: K } })[] {
    return this.rulesFor(fixtureId, key).filter(
      (rule): rule is LimitRule & { constraint: { kind: K } } =>
        rule.mode === 'restrict' && rule.constraint.kind === kind,
    );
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
 * 50–100% on the same dimmer, or two lists of colors with none in common). Only `restrict` rules can clash.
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
    if (!exclude(rule, other)) continue;
    if (!sharesAttribute(rule, other)) continue;
    if ([...limitFixtures(other, rig)].some((id) => mine.has(id))) return other;
  }
  return null;
}

const exclude = (a: LimitRule, b: LimitRule): boolean =>
  isRange(a) && isRange(b)
    ? isEmpty(overlap(rangeOf(a), rangeOf(b)))
    : isColors(a) && isColors(b) && !colorsMeet(a.constraint, b.constraint);

function sharesAttribute(a: LimitRule, b: LimitRule): boolean {
  if (typeof a.attributes === 'string') {
    return typeof b.attributes === 'string'
      ? a.attributes === b.attributes
      : b.attributes.some((name) => coversAttribute(a, name));
  }
  return a.attributes.some((name) => coversAttribute(b, name));
}

/** A value on a fixture and, when a preset gives it, which one. */
export interface ShownValue {
  value: AttributeValue;
  presetId?: string;
}

/** What a fixture's values come to: preset references resolved, its own values on top. */
export function shownValues(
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

/** A fixture's values with those its presets give written out. */
export const plainValues = (
  values: AttributeValues,
  fixtureId: string,
  source: PresetSource,
): AttributeValues =>
  Object.fromEntries(
    [...shownValues(fixtureId, values, source)].map(([key, { value }]) => [key, value]),
  );

function levelOfValue(
  fixtureId: string,
  key: string,
  value: AttributeValue,
  rig: LimitRig,
): number | undefined {
  if (value.kind === 'raw') return value.value;
  return value.kind === 'capability' ? rig.levelOf(fixtureId, key, value) : undefined;
}

export interface LimitBreach {
  rule: LimitRule;
  fixtureId: string;
  /** The attribute key, with its cell (`Color` or `Color.2` for a color). */
  key: string;
  /** Ranges: the level, and the nearest one every `restrict` range and this one allow. */
  level?: number;
  allowed?: number;
  /** Otherwise the color (`#rrggbb`), the function or the attribute that is not allowed. */
  found?: string;
  presetId?: string;
}

/** The values to check, and what is needed to read them. */
export interface LimitSubject {
  fixtureId: string;
  values: AttributeValues;
  source: PresetSource;
  rig: LimitRig;
  /** Set when these are the values a preset holds. */
  preset?: { approved: boolean };
  /**
   * What the fixture shows where `values` say nothing. One color channel alone does not say what
   * color it makes; the others come from here.
   */
  under?: () => AttributeValues | undefined;
}

/** Every value of a fixture that breaks a rule, one entry per rule and attribute. */
export function findBreaches(limits: LimitSet, subject: LimitSubject): LimitBreach[] {
  const { fixtureId, source, rig, preset } = subject;
  if (!limits.covers(fixtureId)) return [];
  const out: LimitBreach[] = [];
  const shown = shownValues(fixtureId, subject.values, source);
  const passes = (rule: LimitRule, presetId: string | undefined): boolean =>
    rule.approvedPresetsMayExceed &&
    (preset
      ? preset.approved
      : presetId !== undefined && source.preset(presetId)?.approved !== undefined);
  for (const [key, { value, presetId }] of shown) {
    const add = (rule: LimitRule, found: Pick<LimitBreach, 'level' | 'allowed' | 'found'>) =>
      out.push({
        rule,
        fixtureId,
        key,
        ...found,
        ...(presetId !== undefined ? { presetId } : {}),
      });
    const together = limits.allowed(fixtureId, key);
    for (const rule of limits.rulesFor(fixtureId, key)) {
      if (passes(rule, presetId)) continue;
      const { constraint } = rule;
      if (isRange(rule)) {
        const level = levelOfValue(fixtureId, key, value, rig);
        const range = rangeOf(rule);
        if (level === undefined || !breaks(range, level)) continue;
        const joint = together ? overlap(range, together) : range;
        add(rule, { level, allowed: intoRange(isEmpty(joint) ? range : joint, level) });
      } else if (constraint.kind === 'capabilities') {
        const found = rig.functionOf(fixtureId, key, value);
        if (found && isForbidden(found, constraint.forbidden)) add(rule, { found: found.name });
      } else if (constraint.kind === 'presetsOnly' && !preset) {
        const category = presetId === undefined ? undefined : source.preset(presetId)?.category;
        if (
          category === undefined ||
          (constraint.categories && !constraint.categories.includes(category))
        ) {
          add(rule, { found: parseAttributeKey(key).attribute });
        }
      }
    }
  }
  const colorRules = limits.allRulesFor(fixtureId).filter(isColors);
  if (colorRules.length > 0) out.push(...colorBreaches(colorRules, subject, shown, passes));
  return out;
}

function colorBreaches(
  rules: readonly ColorsRule[],
  subject: LimitSubject,
  shown: ReadonlyMap<string, ShownValue>,
  passes: (rule: LimitRule, presetId: string | undefined) => boolean,
): LimitBreach[] {
  const { fixtureId, rig } = subject;
  const own = [...shown].filter(([key, { value }]) => valueFamily(key, value) === 'Color');
  if (own.length === 0) return [];
  const values = Object.fromEntries(own.map(([key, { value }]) => [key, value]));
  const full = isPartialColor(fixtureId, values, rig)
    ? { ...subject.under?.(), ...values }
    : values;
  const givers = new Set(own.map(([, { presetId }]) => presetId));
  const presetId = givers.size === 1 ? own[0]?.[1].presetId : undefined;
  const out: LimitBreach[] = [];
  for (const color of colorsOfValues(fixtureId, full, rig)) {
    for (const rule of rules) {
      if (passes(rule, presetId) || isAllowedColor(rule.constraint, color, fixtureId, rig)) {
        continue;
      }
      out.push({
        rule,
        fixtureId,
        key: color.cell === undefined ? 'Color' : `Color.${color.cell}`,
        found: hexOf(color),
        ...(presetId !== undefined ? { presetId } : {}),
      });
    }
  }
  return out;
}

/** Do the values set some of the color channels of a cell but not all of them? */
function isPartialColor(fixtureId: string, values: AttributeValues, rig: LimitRig): boolean {
  if (Object.values(values).some((value) => value.kind === 'color')) return false;
  return rig.colorModel(fixtureId).cells.some((cell) => {
    const names = cell.emitters.size > 0 ? cell.emitters : cell.cmy;
    const set = [...names].filter(
      (name) => (cell.cell !== undefined && `${name}.${cell.cell}` in values) || name in values,
    );
    return set.length > 0 && set.length < names.size;
  });
}

const hitOf = (breach: LimitBreach, outcome: LimitHit['outcome']): LimitHit => {
  const { constraint } = breach.rule;
  return {
    ruleId: breach.rule.id,
    ruleName: breach.rule.name,
    ...(breach.rule.notes ? { notes: breach.rule.notes } : {}),
    outcome,
    fixtureId: breach.fixtureId,
    attribute: breach.key,
    ...(breach.level !== undefined ? { asked: breach.level } : {}),
    ...(breach.allowed !== undefined ? { allowed: breach.allowed } : {}),
    ...(constraint.kind === 'range' ? {} : { constraint: constraint.kind }),
    ...(breach.found !== undefined ? { found: breach.found } : {}),
    ...(constraint.kind === 'colors' ? { only: constraint.allowed.map((c) => c.name) } : {}),
    ...(breach.presetId !== undefined ? { presetId: breach.presetId } : {}),
  };
};

export interface EnforceInput extends Omit<LimitSubject, 'values'> {
  /** The fixture's values as they would be after the change. */
  next: AttributeValues;
  /** As they were: a value that was already there is left alone (it is on the Compliance page). */
  before: AttributeValues;
  /** An admin: nothing is changed, what goes past a limit is noted. */
  exempt: boolean;
  /** Set right what can be (the Fix button): a color becomes the nearest allowed one. */
  fix?: boolean;
}

export interface Enforced {
  /**
   * Values to write on top of `next`: levels, and the channels of a color. One that a preset gave
   * unlinks the fixture from it for that kind of value.
   */
  set: AttributeValues;
  /** Attributes that have no nearest allowed value: they stay as they were before the change. */
  keep: string[];
  hits: LimitHit[];
}

/** Hold a change to one fixture inside the limits. */
export function enforceLimits(limits: LimitSet, input: EnforceInput): Enforced {
  const set: AttributeValues = {};
  const keep = new Set<string>();
  const hits: LimitHit[] = [];
  const breaches = findBreaches(limits, { ...input, values: input.next });
  if (breaches.length === 0) return { set, keep: [], hits };
  const was = new Map(
    findBreaches(limits, { ...input, values: input.before }).map((b) => [
      `${b.rule.id}|${b.key}`,
      b,
    ]),
  );
  for (const breach of breaches) {
    const old = was.get(`${breach.rule.id}|${breach.key}`);
    if (old && isSame(old, breach, input)) continue;
    if (input.exempt) hits.push(hitOf(breach, 'override'));
    else if (breach.rule.mode === 'report') hits.push(hitOf(breach, 'reported'));
    else if (breach.allowed !== undefined) {
      hits.push(hitOf(breach, 'clamped'));
      set[breach.key] = { kind: 'raw', value: breach.allowed };
    } else if (!input.fix) {
      hits.push(hitOf(breach, 'kept'));
      keep.add(breach.key);
    } else if (isColors(breach.rule)) {
      const channels = nearestChannels(limits, input, breach);
      if (!channels) continue;
      hits.push(hitOf(breach, 'clamped'));
      for (const [key, value] of Object.entries(channels)) set[key] = { kind: 'raw', value };
    }
  }
  return { set, keep: [...keep], hits };
}

/** Was a value past the limit in the same way before the change? */
function isSame(old: LimitBreach, breach: LimitBreach, input: EnforceInput): boolean {
  if (breach.level !== undefined) {
    return old.level !== undefined && Math.abs(old.level - breach.level) <= EPSILON;
  }
  if (breach.rule.constraint.kind !== 'presetsOnly') return old.found === breach.found;
  const read = (values: AttributeValues) =>
    JSON.stringify(shownValues(input.fixtureId, values, input.source).get(breach.key)?.value);
  return old.presetId === breach.presetId && read(input.before) === read(input.next);
}

/** The channels of the allowed color nearest to what a cell shows, as bright as it is now. */
function nearestChannels(
  limits: LimitSet,
  input: EnforceInput,
  breach: LimitBreach,
): Record<string, number> | null {
  const { fixtureId, rig } = input;
  const values = plainValues(input.next, fixtureId, input.source);
  const full = isPartialColor(fixtureId, colorPart(values), rig)
    ? { ...input.under?.(), ...values }
    : values;
  const cellKey = (color: CellColor) =>
    color.cell === undefined ? 'Color' : `Color.${color.cell}`;
  const color = colorsOfValues(fixtureId, full, rig).find((c) => cellKey(c) === breach.key);
  if (!color) return null;
  const rules = limits.holding(fixtureId, 'Color', 'colors').map((rule) => rule.constraint);
  const nearest = nearestAllowed(rules, color);
  if (!nearest) return null;
  const usesWhite = Object.entries(full).some(
    ([key, value]) => /^ColorAdd_(W|WW|CW)\b/.test(key) && value.kind === 'raw' && value.value > 0,
  );
  const model = rig.colorModel(fixtureId);
  return channelsForColor(nearest.hex, color.level, model, color.cell, usesWhite);
}

const colorPart = (values: AttributeValues): AttributeValues =>
  Object.fromEntries(
    Object.entries(values).filter(([key, value]) => valueFamily(key, value) === 'Color'),
  );

/**
 * What the cues of a list track from the cues before them, for {@link LimitSubject.under}. Worked
 * out when first asked for: only a color that is set in part needs it.
 */
export function trackedInCues(
  list: ResolvableCuelist,
  source: PresetSource,
): (index: number) => (fixtureId: string) => AttributeValues | undefined {
  let resolved: ResolvedCuelist | null = null;
  return (index) => (fixtureId) => {
    if (index < 1 || list.cues[index]?.mode === 'blocked') return undefined;
    resolved ??= resolveCuelist(list, { unrecorded: false, presets: source });
    const look = resolved.cues[index - 1]?.look[fixtureId];
    return look && plainValues(lookToValues(look), fixtureId, source);
  };
}

/** The attribute names or families an effect drives, as far as a limit is concerned. */
function effectTouches(fx: Pick<EffectTemplate, 'kind' | 'attributes'>, rule: LimitRule): boolean {
  const { constraint } = rule;
  if (constraint.kind === 'capabilities') {
    const names = constraint.forbidden.flatMap((f) => ('attribute' in f ? [f.attribute] : []));
    const kinds = constraint.forbidden.some((f) => 'kind' in f);
    if (fx.kind === 'color-chase' || fx.kind === 'position-shape') return false;
    return typeof fx.attributes === 'string'
      ? (kinds && fx.attributes === 'Beam') ||
          names.some((name) => attributeCategory(name) === fx.attributes)
      : fx.attributes.some(
          (name) => names.includes(name) || (kinds && attributeCategory(name) === 'Beam'),
        );
  }
  if (fx.kind === 'color-chase') return coversAttribute(rule, 'ColorAdd_R');
  if (fx.kind === 'position-shape')
    return coversAttribute(rule, 'Pan') || coversAttribute(rule, 'Tilt');
  if (typeof fx.attributes !== 'string') {
    return fx.attributes.some((name) => coversAttribute(rule, name));
  }
  return typeof rule.attributes === 'string'
    ? rule.attributes === 'All' || rule.attributes === fx.attributes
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
  /** Rules on attributes the effect drives that cannot be checked for it. */
  unchecked: LimitRule[];
}

/**
 * An effect against the rules of the fixtures it runs on. `fromPreset`: a preset gives it, which is
 * what a rule that allows presets only asks for.
 */
export function checkEffect(
  limits: LimitSet,
  fx: Pick<EffectTemplate, 'kind' | 'mode' | 'offset' | 'size' | 'attributes'>,
  fixtureIds: Iterable<string>,
  fromPreset = false,
): EffectCheck {
  const swing = effectSwing(fx);
  const breaches = new Map<string, LimitBreach>();
  const unchecked = new Map<string, LimitRule>();
  const probe = typeof fx.attributes === 'string' ? PROBES[fx.attributes] : fx.attributes[0];
  for (const fixtureId of fixtureIds) {
    for (const rule of limits.allRulesFor(fixtureId)) {
      if (breaches.has(rule.id) || unchecked.has(rule.id) || !effectTouches(fx, rule)) continue;
      if (fromPreset && rule.constraint.kind === 'presetsOnly') continue;
      if (!swing || !isRange(rule)) {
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
      if (rule.mode === 'restrict' && isRange(rule) && effectTouches(fx, rule)) {
        range = overlap(range, rangeOf(rule));
      }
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
