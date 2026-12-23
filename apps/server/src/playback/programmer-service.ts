import {
  BeaconError,
  compileEffects,
  compilePresetEffects,
  compileSlotValues,
  expandSelection,
  hasPermission,
  presetFixturesKey,
  presetHasFollowingEffects,
  presetRefFixtures,
  startedPresets,
  yieldToPreset,
  attributeFamily,
  intoRange,
} from '@beacon/core';
import type {
  Actor,
  AttributeValue,
  AttributeValues,
  EffectInstance,
  FixtureValues,
  Preset,
  PresetUnlinkMode,
  ProgramEffect,
  ProgrammerBuffer,
  ProgrammerMode,
  SlotValues,
  LimitHit,
} from '@beacon/core';
import type { EngineFacade } from '../engine/facade.js';
import { holdValues } from '../limits/enforce.js';
import type { LimitCheck } from '../limits/enforce.js';
import type { LimitsService } from '../limits/limits-service.js';
import type { EventBus } from '../events/bus.js';
import type { CompiledShow, ProgramService } from './program-service.js';
import { UnlinkTally, unlinkForEdit } from './unlink.js';
import { mergeOver, presetRefKey } from './values.js';

/** Programmer value for a relative change (`programmer.setAttribute`). */
export interface RelativeChange {
  kind: 'relative';
  delta: number;
}

/** One actor's programmer. See {@link ProgrammerService}. */
interface Buffer {
  selection: string[];
  /** The selection being stepped through (`selection.next/prev`), and the current index. */
  stepSet: string[] | null;
  stepIndex: number;
  values: Record<string, AttributeValues>;
  /** Write order per `${fixtureId}\0${key}`, for "last write wins" between actors. */
  stamps: Map<string, number>;
  /** The actor's effects by effect id (insertion order = order of first programming). */
  effects: Map<string, EffectInstance>;
  /** Write order per effect id, for "last write wins" between actors. */
  effectStamps: Map<string, number>;
  mode: ProgrammerMode;
  /** Whose it is, for people. */
  who: string;
  highlight: boolean;
  /** Highlighted by someone the limits do not hold. */
  highlightFree?: boolean;
}

export const programmerTopic = 'programmer';

/** The id an actor's buffer is stored under. */
export const actorKey = (actor: Pick<Actor, 'kind' | 'id'>): string => `${actor.kind}:${actor.id}`;

const stampKey = (fixtureId: string, key: string): string => `${fixtureId}\u0000${key}`;

const OPEN_WHITE = new Set([
  'ColorAdd_R',
  'ColorAdd_G',
  'ColorAdd_B',
  'ColorAdd_W',
  'ColorAdd_WW',
  'ColorAdd_CW',
]);

/**
 * The keys an edit wrote: those of `incoming` that are still there, and those whose value is new
 * (a color stored as channel values writes other keys than the one it came in under).
 */
function changedKeys(
  before: AttributeValues,
  after: AttributeValues,
  incoming: AttributeValues,
): string[] {
  const keys = new Set(Object.keys(incoming).filter((key) => key in after));
  for (const key of Object.keys(after)) if (after[key] !== before[key]) keys.add(key);
  return [...keys];
}

/** How long output pushes wait for the next program load after a record (see `deferSync`). */
const DEFER_MAX_MS = 2000;

/**
 * Programmers (SPEC §5.1, §5.4, §9.3).
 *
 * **Design.** Every actor (user session, API token, surface) has its OWN buffer:
 * `{ selection, values, mode: 'live' | 'blind', highlight }`. There is one engine
 * programmer layer: the merge of the values of every buffer in `live` mode, where the most
 * recent write wins per fixture and attribute. Buffers in `blind` mode never touch the output:
 * their values are only staged (previewed with `GET /preview/programmer`, recorded with
 * `cue.record`). Switching a
 * buffer to `live` publishes its staged values; switching to `blind` takes them off the output.
 * Only API tokens can be blind: MCP ones, and ones without `programmer.live`, start that way. A
 * person always edits Live.
 *
 * **Output.** After each change the merged live values are compiled against the current
 * program (`compileSlotValues`, so presets, color intents and capabilities resolve like cue
 * values) and diffed against what was last sent; only changed slots are pushed to the engine
 * (`setProgrammer`), and a shrinking set is replaced (`clearProgrammer` + `setProgrammer`).
 * Highlight is overlaid on the compiled slots (intensity to the channel's `highlight` value,
 * default full, plus open white on emitters). After every program load the programmer and
 * parked values are re-sent compiled against the new slot layout.
 *
 * **Effects** (SPEC §6). A buffer also holds effects (`programmer.setEffect`). Like values, the
 * effects of all live buffers are merged (last write wins per effect id, oldest first) and
 * compiled against the current program (`compileEffects`, plus the effects of FX presets the
 * merged values reference, `compilePresetEffects`) and handed to the engine with
 * `setProgrammerEffects` whenever that set changes and after every program load. Blind buffers
 * never reach the engine.
 *
 * **Events.** The `programmer` WebSocket topic carries the subscriber's own buffer on every
 * change (the bus event is tagged with the actor; the hub only delivers it to that actor's
 * sessions).
 */
export class ProgrammerService {
  readonly #buffers = new Map<string, Buffer>();
  readonly #engine: EngineFacade;
  readonly #program: ProgramService;
  readonly #bus: EventBus;
  readonly #limits: LimitsService | undefined;
  /** What the engine's programmer layer holds, by slot key. */
  #sent = new Map<string, number>();
  /** Key of the effect set last sent to the engine (see `#syncEffects`), and what it compiled to. */
  #sentEffects: { key: string; effects: ProgramEffect[] } | null = null;
  #stamp = 0;
  #showId: string | null | undefined;
  #hold = false;
  #holdTimer: NodeJS.Timeout | null = null;
  #unsubscribe: (() => void) | null = null;

  constructor(options: {
    engine: EngineFacade;
    program: ProgramService;
    bus: EventBus;
    limits?: LimitsService;
  }) {
    this.#limits = options.limits;
    this.#engine = options.engine;
    this.#program = options.program;
    this.#bus = options.bus;
  }

  start(): void {
    this.#unsubscribe ??= this.#program.onLoaded((compiled) => this.#onLoaded(compiled));
    const current = this.#program.current();
    if (current) this.#onLoaded(current);
  }

  stop(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#holdTimer) clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
  }

  // ---- buffers -----------------------------------------------------------------------------

  #buffer(actor: Actor): Buffer {
    const key = actorKey(actor);
    let buffer = this.#buffers.get(key);
    if (!buffer) {
      buffer = {
        who: actor.displayName,
        selection: [],
        stepSet: null,
        stepIndex: 0,
        values: {},
        stamps: new Map(),
        effects: new Map(),
        effectStamps: new Map(),
        // SPEC §11.4: MCP edits are blind by default.
        mode:
          actor.kind === 'token' &&
          (actor.via === 'mcp' || !hasPermission(actor, 'programmer.live'))
            ? 'blind'
            : 'live',
        highlight: false,
      };
      this.#buffers.set(key, buffer);
    }
    return buffer;
  }

  /** The actor's buffer as sent over the API. */
  view(actor: Actor): ProgrammerBuffer {
    return this.#viewOf(this.#buffer(actor));
  }

  /** The values the actor has programmed (not a copy: read only). */
  values(actor: Actor): Readonly<FixtureValues> {
    return this.#buffer(actor).values;
  }

  /** The effects the actor has programmed, in order (not a copy: read only). */
  effects(actor: Actor): readonly EffectInstance[] {
    return [...this.#buffer(actor).effects.values()];
  }

  /** What every live buffer holds, with whose it is (the Compliance page). */
  liveContents(): { who: string; values: FixtureValues; effects: EffectInstance[] }[] {
    return [...this.#buffers.values()]
      .filter((b) => b.mode === 'live' && (Object.keys(b.values).length > 0 || b.effects.size > 0))
      .map((b) => ({ who: b.who, values: b.values, effects: [...b.effects.values()] }));
  }

  mode(actor: Actor): ProgrammerMode {
    return this.#buffer(actor).mode;
  }

  selection(actor: Actor): readonly string[] {
    return this.#buffer(actor).selection;
  }

  /** Throw FORBIDDEN unless the actor may use the programmer in `mode`. */
  assertMayUse(actor: Actor, mode: ProgrammerMode): void {
    if (mode === 'blind') {
      if (actor.kind === 'token') return;
      throw BeaconError.forbidden('Only API tokens can edit in blind; edit Live or a cue instead');
    }
    if (!hasPermission(actor, 'programmer.live')) {
      throw BeaconError.forbidden('Missing permission "programmer.live" for live editing');
    }
  }

  // ---- selection ---------------------------------------------------------------------------

  /** Expand fixture ids and group ids to ordered fixture ids; unknown ids are NOT_FOUND. */
  expand(
    ids: { fixtureIds?: readonly string[] | undefined; groupIds?: readonly string[] | undefined },
    compiled: CompiledShow,
  ): string[] {
    const fixtureIds = ids.fixtureIds ?? [];
    const groupIds = ids.groupIds ?? [];
    const unknownFixtures = fixtureIds.filter((id) => !compiled.ctx.fixtures.has(id));
    if (unknownFixtures.length > 0) {
      throw BeaconError.notFound(`Unknown fixture${unknownFixtures.length === 1 ? '' : 's'}`, {
        ids: unknownFixtures.slice(0, 20),
      });
    }
    const unknownGroups = groupIds.filter((id) => !compiled.ctx.groups.has(id));
    if (unknownGroups.length > 0) {
      throw BeaconError.notFound(`Unknown group${unknownGroups.length === 1 ? '' : 's'}`, {
        ids: unknownGroups,
      });
    }
    return expandSelection(
      [...fixtureIds, ...groupIds],
      compiled.ctx.groups,
      new Set(compiled.ctx.fixtures.keys()),
    );
  }

  setSelection(actor: Actor, fixtureIds: readonly string[]): void {
    const b = this.#buffer(actor);
    b.selection = [...fixtureIds];
    b.stepSet = null;
    b.stepIndex = 0;
    this.#changed(actor, b, b.highlight);
  }

  addSelection(actor: Actor, fixtureIds: readonly string[]): void {
    const b = this.#buffer(actor);
    const seen = new Set(b.selection);
    for (const id of fixtureIds) {
      if (!seen.has(id)) {
        seen.add(id);
        b.selection.push(id);
      }
    }
    b.stepSet = null;
    b.stepIndex = 0;
    this.#changed(actor, b, b.highlight);
  }

  /**
   * Step through the selection like a console: the first call remembers the selection and
   * narrows it to one fixture; later calls move through the remembered set, wrapping around.
   */
  step(actor: Actor, direction: 1 | -1): void {
    const b = this.#buffer(actor);
    if (!b.stepSet) {
      if (b.selection.length === 0) return;
      b.stepSet = [...b.selection];
      b.stepIndex = direction === 1 ? 0 : b.stepSet.length - 1;
    } else {
      const n = b.stepSet.length;
      b.stepIndex = (b.stepIndex + direction + n) % n;
    }
    b.selection = [b.stepSet[b.stepIndex] as string];
    this.#changed(actor, b, b.highlight);
  }

  // ---- values ------------------------------------------------------------------------------

  /** Whether a fixture has what `value` needs: the attribute, or any color control. */
  hasAttribute(
    compiled: CompiledShow,
    fixtureId: string,
    key: string,
    value: AttributeValue,
  ): boolean {
    const { index } = compiled.ctx;
    if (value.kind === 'preset') return true;
    if (value.kind === 'color') return index.colorModel(fixtureId).cells.length > 0;
    return index.slotsForKey(fixtureId, key).length > 0;
  }

  /**
   * The part of `values` the rig can take: fixtures that exist, with the attributes each one
   * has. `skipped` lists the fixtures left with nothing.
   */
  acceptable(
    compiled: CompiledShow,
    values: Readonly<FixtureValues>,
  ): { accepted: FixtureValues; count: number; skipped: string[] } {
    const accepted: Record<string, AttributeValues> = {};
    const skipped: string[] = [];
    let count = 0;
    for (const [fixtureId, own] of Object.entries(values as Record<string, AttributeValues>)) {
      const kept: AttributeValues = {};
      if (compiled.ctx.fixtures.has(fixtureId)) {
        for (const [key, value] of Object.entries(own)) {
          if (this.hasAttribute(compiled, fixtureId, key, value)) kept[key] = value;
        }
      }
      const n = Object.keys(kept).length;
      if (n === 0) skipped.push(fixtureId);
      else {
        accepted[fixtureId] = kept;
        count += n;
      }
    }
    return { accepted: accepted, count, skipped };
  }

  /** Merge already accepted values (see {@link acceptable}) and effects into the buffer. */
  setValues(
    actor: Actor,
    compiled: CompiledShow,
    accepted: Readonly<FixtureValues>,
    effects: readonly EffectInstance[],
    lookup: (presetId: string) => Preset | undefined,
    unlinkMode: PresetUnlinkMode,
    check?: LimitCheck,
  ): { unlinked: UnlinkTally; hits: LimitHit[] } {
    const b = this.#buffer(actor);
    const was = this.#before(b, Object.keys(accepted));
    const tally = this.#unlink(b, compiled, accepted, lookup, unlinkMode);
    for (const [fixtureId, own] of Object.entries(accepted as Record<string, AttributeValues>)) {
      const profileId = compiled.ctx.fixtures.get(fixtureId)?.profileId;
      const before = b.values[fixtureId] ?? {};
      const model = compiled.ctx.index.colorModel(fixtureId);
      const next = mergeOver(before, own, fixtureId, profileId, lookup, model);
      b.values[fixtureId] = next;
      for (const key of changedKeys(before, next, own)) {
        b.stamps.set(stampKey(fixtureId, key), ++this.#stamp);
      }
    }
    for (const effect of effects) {
      b.effects.set(effect.id, structuredClone(effect));
      b.effectStamps.set(effect.id, ++this.#stamp);
    }
    for (const [presetId, on] of startedPresets(accepted)) this.#yieldEffects(b, presetId, on);
    const hits = this.#holdLimits(b, was, check);
    this.#changed(actor, b, false);
    return { unlinked: tally, hits };
  }

  /** What some fixtures hold now, to compare with after an edit. */
  #before(b: Buffer, fixtureIds: readonly string[]): Record<string, AttributeValues> {
    return Object.fromEntries(fixtureIds.map((id) => [id, { ...b.values[id] }]));
  }

  /** Hold what an edit just wrote inside the limits, before any of it reaches the output. */
  #holdLimits(
    b: Buffer,
    before: Readonly<Record<string, AttributeValues>>,
    check: LimitCheck | undefined,
  ): LimitHit[] {
    if (!check || check.set.isEmpty) return [];
    const next = Object.fromEntries(Object.keys(before).map((id) => [id, b.values[id]]));
    const held = { ...check, under: (id: string) => this.#liveColor(id) };
    const { values, hits, changed } = holdValues(held, next, before);
    if (changed) {
      const rest = { ...b.values };
      for (const id of Object.keys(next)) delete rest[id];
      this.#putValues(b, { ...rest, ...values });
    }
    return hits;
  }

  /** The color channels of a fixture as the stage shows them, or their defaults. */
  #liveColor(fixtureId: string): AttributeValues | undefined {
    const compiled = this.#program.current();
    if (!compiled) return undefined;
    const live = this.#engine.getSlotValues();
    const now = live && live.programVersion === compiled.version ? live.values : null;
    const out: AttributeValues = {};
    for (const slot of compiled.ctx.index.fixtureSlots(fixtureId)) {
      const def = compiled.program.slots[slot];
      if (!def || attributeFamily(def.attribute) !== 'Color') continue;
      out[def.attribute] = { kind: 'raw', value: now?.[slot] ?? def.default };
    }
    return out;
  }

  /**
   * Unlink fixtures from the presets that give what is about to change (SPEC §4.6): their look
   * stays, from values of their own.
   */
  #unlink(
    b: Buffer,
    compiled: CompiledShow,
    incoming: Readonly<Record<string, AttributeValues>>,
    lookup: (presetId: string) => Preset | undefined,
    mode: PresetUnlinkMode,
  ): UnlinkTally {
    const tally = new UnlinkTally();
    const ids = Object.keys(incoming);
    if (ids.every((id) => !Object.values(b.values[id] ?? {}).some((v) => v.kind === 'preset'))) {
      return tally;
    }
    const before = b.values;
    const next = unlinkForEdit({
      values: before,
      effects: [],
      incoming,
      mode,
      source: { preset: lookup, profileOf: (id) => compiled.ctx.fixtures.get(id)?.profileId },
      colorModel: (id) => compiled.ctx.index.colorModel(id),
      tally,
    });
    this.#putValues(b, next.values);
    for (const effect of next.effects) this.#putEffect(b, effect);
    return tally;
  }

  /** Store `next` as the buffer's values, stamping only what changes. */
  #putValues(b: Buffer, next: Readonly<Record<string, AttributeValues>>): void {
    const before = b.values;
    for (const id of new Set([...Object.keys(before), ...Object.keys(next)])) {
      const own = next[id];
      if (own === before[id]) continue;
      if (!own) {
        delete b.values[id];
        continue;
      }
      for (const key of changedKeys(before[id] ?? {}, own, {})) {
        b.stamps.set(stampKey(id, key), ++this.#stamp);
      }
      b.values[id] = own;
    }
  }

  #putEffect(b: Buffer, effect: EffectInstance): void {
    b.effects.set(effect.id, structuredClone(effect));
    b.effectStamps.set(effect.id, ++this.#stamp);
  }

  /** Store an edited buffer (see `editEffect`): values and effects as given. */
  replaceContent(
    actor: Actor,
    values: Readonly<Record<string, AttributeValues>>,
    effects: readonly EffectInstance[],
  ): void {
    const b = this.#buffer(actor);
    this.#putValues(b, values);
    const kept = new Set(effects.map((effect) => effect.id as string));
    for (const id of [...b.effects.keys()]) {
      if (kept.has(id)) continue;
      b.effects.delete(id);
      b.effectStamps.delete(id);
    }
    for (const effect of effects) {
      if (b.effects.get(effect.id) !== effect) this.#putEffect(b, effect);
    }
    this.#changed(actor, b, false);
  }

  /** A preset applied (again) takes over from the copies of its effects. */
  #yieldEffects(b: Buffer, presetId: string, fixtureIds: ReadonlySet<string>): void {
    for (const effect of [...b.effects.values()]) {
      if (effect.unlinkedFrom !== presetId) continue;
      const left = yieldToPreset([effect], presetId, fixtureIds)[0];
      if (left) b.effects.set(effect.id, left);
      else {
        b.effects.delete(effect.id);
        b.effectStamps.delete(effect.id);
      }
    }
  }

  /**
   * The current raw value of an attribute, for relative changes: the programmer's own value,
   * else the live slot value, else the slot default. `undefined` when the fixture has no such
   * attribute.
   */
  baseValue(
    actor: Actor,
    compiled: CompiledShow,
    fixtureId: string,
    key: string,
  ): number | undefined {
    const own = this.#buffer(actor).values[fixtureId]?.[key];
    if (own?.kind === 'raw') return own.value;
    const slot = compiled.ctx.index.slotsForKey(fixtureId, key)[0];
    if (slot === undefined) return undefined;
    const live = this.#engine.getSlotValues();
    if (live && live.programVersion === compiled.version) return live.values[slot];
    return compiled.program.slots[slot]?.default;
  }

  /**
   * Set `value` for attribute `key` on `fixtureIds`. Returns the fixtures it was applied to and
   * those skipped (no such attribute).
   */
  setValue(
    actor: Actor,
    compiled: CompiledShow,
    fixtureIds: readonly string[],
    key: string,
    value: AttributeValue | RelativeChange,
    lookup: (presetId: string) => Preset | undefined,
    unlinkMode: PresetUnlinkMode,
    check?: LimitCheck,
  ): { applied: string[]; skipped: string[]; unlinked: UnlinkTally; hits: LimitHit[] } {
    const b = this.#buffer(actor);
    const applied: string[] = [];
    const skipped: string[] = [];
    const incoming: Record<string, AttributeValues> = {};
    for (const fixtureId of fixtureIds) {
      let next: AttributeValue;
      if (value.kind === 'relative') {
        const base = this.baseValue(actor, compiled, fixtureId, key);
        if (base === undefined) {
          skipped.push(fixtureId);
          continue;
        }
        next = { kind: 'raw', value: Math.min(1, Math.max(0, base + value.delta)) };
      } else {
        if (!this.hasAttribute(compiled, fixtureId, key, value)) {
          skipped.push(fixtureId);
          continue;
        }
        next = value;
      }
      incoming[fixtureId] = { [key]: next };
    }
    const was = this.#before(b, Object.keys(incoming));
    const unlinked = this.#unlink(b, compiled, incoming, lookup, unlinkMode);
    for (const [fixtureId, own] of Object.entries(incoming)) {
      const profileId = compiled.ctx.fixtures.get(fixtureId)?.profileId;
      const before = b.values[fixtureId] ?? {};
      const model = compiled.ctx.index.colorModel(fixtureId);
      const merged = mergeOver(before, own, fixtureId, profileId, lookup, model);
      b.values[fixtureId] = merged;
      for (const changed of changedKeys(before, merged, own)) {
        b.stamps.set(stampKey(fixtureId, changed), ++this.#stamp);
      }
      applied.push(fixtureId);
    }
    for (const [presetId, on] of startedPresets(incoming)) this.#yieldEffects(b, presetId, on);
    const hits = this.#holdLimits(b, was, check);
    this.#changed(actor, b, false);
    return { applied, skipped, unlinked, hits };
  }

  /**
   * Apply a preset by reference to the fixtures that have values in it, or to every fixture
   * when it holds effects without targets (an FX preset: they run on the fixtures it is on).
   */
  applyPreset(
    actor: Actor,
    compiled: CompiledShow,
    preset: Preset,
    fixtureIds: readonly string[],
    lookup: (presetId: string) => Preset | undefined,
    check?: LimitCheck,
  ): { applied: string[]; skipped: string[]; hits: LimitHit[] } {
    const b = this.#buffer(actor);
    const was = this.#before(b, fixtureIds);
    const applied: string[] = [];
    const skipped: string[] = [];
    const key = presetRefKey(preset.category);
    const byFixture = preset.values.byFixture as Record<string, unknown>;
    const byProfile = preset.values.byProfile as Record<string, unknown>;
    const following = presetHasFollowingEffects(preset);
    for (const fixtureId of fixtureIds) {
      const profileId = compiled.ctx.fixtures.get(fixtureId)?.profileId;
      const has =
        following || fixtureId in byFixture || (profileId !== undefined && profileId in byProfile);
      if (!has) {
        skipped.push(fixtureId);
        continue;
      }
      b.values[fixtureId] = mergeOver(
        b.values[fixtureId] ?? {},
        { [key]: { kind: 'preset', presetId: preset.id } },
        fixtureId,
        profileId,
        lookup,
      );
      b.stamps.set(stampKey(fixtureId, key), ++this.#stamp);
      applied.push(fixtureId);
    }
    this.#yieldEffects(b, preset.id, new Set(applied));
    const hits = this.#holdLimits(b, was, check);
    this.#changed(actor, b, false);
    return { applied, skipped, hits };
  }

  /** Add an effect, or replace the one with the same id (keeping its position). */
  setEffect(actor: Actor, effect: EffectInstance): void {
    const b = this.#buffer(actor);
    b.effects.set(effect.id, structuredClone(effect));
    b.effectStamps.set(effect.id, ++this.#stamp);
    this.#changed(actor, b, false);
  }

  removeEffect(actor: Actor, effectId: string): boolean {
    const b = this.#buffer(actor);
    const removed = b.effects.delete(effectId);
    b.effectStamps.delete(effectId);
    if (removed) this.#changed(actor, b, false);
    return removed;
  }

  /** Remove all effects of the actor; returns how many there were. */
  clearEffects(actor: Actor): number {
    const b = this.#buffer(actor);
    const n = b.effects.size;
    b.effects.clear();
    b.effectStamps.clear();
    if (n > 0) this.#changed(actor, b, false);
    return n;
  }

  setHighlight(actor: Actor, on: boolean, free = false): void {
    const b = this.#buffer(actor);
    b.highlight = on;
    b.highlightFree = free;
    this.#changed(actor, b, true);
  }

  /** Clear values, effects and highlight. Returns how many fixtures held values. */
  clear(actor: Actor, fadeSec = 0): number {
    const b = this.#buffer(actor);
    const cleared = Object.keys(b.values).length;
    b.values = {};
    b.stamps.clear();
    b.effects.clear();
    b.effectStamps.clear();
    b.highlight = false;
    this.#changed(actor, b, true, fadeSec);
    return cleared;
  }

  /**
   * Clear the buffer after `cue.record`. The buffer is emptied at once, but the output waits for
   * the program to be recompiled with the new cue (so the look does not flash back to the old
   * cue for a moment); a safety timer releases it if no recompile arrives.
   */
  clearAfterRecord(actor: Actor): void {
    const b = this.#buffer(actor);
    b.values = {};
    b.stamps.clear();
    b.effects.clear();
    b.effectStamps.clear();
    b.highlight = false;
    if (this.#program.pending) this.#deferSync();
    this.#changed(actor, b, true);
  }

  setMode(actor: Actor, mode: ProgrammerMode): void {
    const b = this.#buffer(actor);
    b.mode = mode;
    this.#changed(actor, b, true);
  }

  // ---- output ------------------------------------------------------------------------------

  #deferSync(): void {
    this.#hold = true;
    if (this.#holdTimer) clearTimeout(this.#holdTimer);
    this.#holdTimer = setTimeout(() => {
      this.#holdTimer = null;
      this.#hold = false;
      this.sync();
    }, DEFER_MAX_MS);
    this.#holdTimer.unref();
  }

  #changed(actor: Actor, b: Buffer, affectsOutput: boolean, fadeSec = 0): void {
    this.#bus.publish({
      topic: programmerTopic,
      data: this.view(actor),
      actor: { kind: actor.kind, id: actor.id },
    });
    // Any buffer in live mode contributes, so only live edits (or mode switches, clears and
    // highlight, which pass `affectsOutput`) need a push; sync diffs, so a blind edit that
    // changes nothing on stage sends nothing.
    if (b.mode === 'live' || affectsOutput) this.sync(fadeSec);
  }

  /** The merged values of all live buffers: last write wins per fixture and attribute. */
  merged(): FixtureValues {
    const live = [...this.#buffers.values()].filter((b) => b.mode === 'live');
    if (live.length === 1) return (live[0] as Buffer).values;
    const out: Record<string, AttributeValues> = {};
    const winner = new Map<string, number>();
    for (const b of live) {
      for (const fixtureId in b.values) {
        for (const key in b.values[fixtureId]) {
          const stamp = b.stamps.get(stampKey(fixtureId, key)) ?? 0;
          const id = stampKey(fixtureId, key);
          if ((winner.get(id) ?? -1) > stamp) continue;
          winner.set(id, stamp);
          (out[fixtureId] ??= {})[key] = b.values[fixtureId][key] as AttributeValue;
        }
      }
    }
    return out;
  }

  /** The effects of all live buffers: last write wins per id, ordered by write time. */
  mergedEffects(): EffectInstance[] {
    const winner = new Map<string, { stamp: number; effect: EffectInstance }>();
    for (const b of this.#buffers.values()) {
      if (b.mode !== 'live') continue;
      for (const [id, effect] of b.effects) {
        const stamp = b.effectStamps.get(id) ?? 0;
        if ((winner.get(id)?.stamp ?? -1) <= stamp) winner.set(id, { stamp, effect });
      }
    }
    return [...winner.values()].sort((a, b) => a.stamp - b.stamp).map((w) => w.effect);
  }

  /**
   * The effects the programmer layer runs, compiled against `compiled`: the merged live effects
   * plus those of FX presets the merged values reference. Cached until something changes.
   */
  liveProgramEffects(compiled: CompiledShow): ProgramEffect[] {
    const effects = this.mergedEffects();
    const values = this.merged();
    const key = `${compiled.version}|${JSON.stringify(effects)}|${presetFixturesKey(presetRefFixtures(values))}`;
    if (this.#sentEffects?.key === key) return this.#sentEffects.effects;
    return [
      ...compilePresetEffects(values, compiled.ctx),
      ...compileEffects(effects, compiled.ctx),
    ];
  }

  /** Push the programmer's compiled effects to the engine when they changed. */
  #syncEffects(compiled: CompiledShow, force: boolean): void {
    const effects = this.mergedEffects();
    const values = this.merged();
    const key = `${compiled.version}|${JSON.stringify(effects)}|${presetFixturesKey(presetRefFixtures(values))}`;
    if (!force && this.#sentEffects?.key === key) return;
    const programEffects = [
      ...compilePresetEffects(values, compiled.ctx),
      ...compileEffects(effects, compiled.ctx),
    ];
    // Nothing running before and nothing now: no need to wake the engine.
    const idle = programEffects.length === 0 && (this.#sentEffects?.effects.length ?? 0) === 0;
    this.#sentEffects = { key, effects: programEffects };
    if (idle) return;
    this.#engine.setProgrammerEffects(programEffects);
  }

  /** Slot values of the highlighted fixtures (intensity and open white). */
  #highlightSlots(compiled: CompiledShow): Map<number, number> {
    const out = new Map<number, number>();
    const { index } = compiled.ctx;
    for (const b of this.#buffers.values()) {
      if (b.mode !== 'live' || !b.highlight) continue;
      for (const fixtureId of b.selection) {
        const keepsColor =
          !b.highlightFree &&
          this.#limits?.set
            .holding(fixtureId, 'Color', 'colors')
            .some((rule) => rule.highlightObeys) === true;
        for (const slot of index.fixtureSlots(fixtureId)) {
          const def = compiled.program.slots[slot];
          if (!def) continue;
          if (keepsColor && attributeFamily(def.attribute) === 'Color') continue;
          const channel = index.channelOf(slot);
          let level = channel?.highlight;
          if (level === undefined) {
            if (!def.intensity && !OPEN_WHITE.has(def.attribute.split('.')[0] as string)) continue;
            level = 1;
          }
          const range = b.highlightFree
            ? null
            : this.#limits?.set.allowed(fixtureId, def.attribute, true);
          out.set(slot, range ? intoRange(range, level) : level);
        }
      }
    }
    return out;
  }

  /** What the programmer layer should hold, by slot key. */
  #desired(compiled: CompiledShow): Map<string, number> {
    const { slots, values } = compileSlotValues(this.merged(), compiled.ctx);
    const byIndex = new Map<number, number>();
    for (let k = 0; k < slots.length; k++) byIndex.set(slots[k] as number, values[k] as number);
    for (const [slot, value] of this.#highlightSlots(compiled)) byIndex.set(slot, value);
    const out = new Map<string, number>();
    for (const [slot, value] of byIndex) {
      const def = compiled.program.slots[slot];
      if (def) out.set(def.key, value);
    }
    return out;
  }

  /**
   * Slot key -> the value the Live layer holds for it (every live buffer merged, highlight
   * included), before the Grand Master. Reads the same map `sync` pushes to the engine.
   */
  layerValues(compiled: CompiledShow): Map<string, number> {
    return this.#desired(compiled);
  }

  /** Push the merged live programmer to the engine (only what changed). */
  sync(fadeSec = 0, force = false): void {
    if (this.#hold && !force) return;
    const compiled = this.#program.current();
    if (!compiled) return;
    const desired = this.#desired(compiled);
    const removed = [...this.#sent.keys()].some((key) => !desired.has(key));
    if (removed) this.#engine.clearProgrammer(fadeSec);
    const index = new Map(compiled.program.slots.map((slot, i) => [slot.key, i]));
    const slots: number[] = [];
    const values: number[] = [];
    for (const [key, value] of desired) {
      if (!force && !removed && this.#sent.get(key) === value) continue;
      const i = index.get(key);
      if (i === undefined) continue;
      slots.push(i);
      values.push(value);
    }
    if (slots.length > 0) {
      this.#engine.setProgrammer(
        { slots: Int32Array.from(slots), values: Float32Array.from(values) },
        0,
      );
    }
    this.#sent = desired;
    this.#syncEffects(compiled, force);
  }

  /** Push the venue's parked values to the engine. */
  syncParked(compiled: CompiledShow): void {
    const parked: SlotValues = compileSlotValues(compiled.parked, compiled.ctx);
    this.#engine.setParked(parked);
  }

  #onLoaded(compiled: CompiledShow): void {
    if (this.#showId !== undefined && compiled.showId !== this.#showId) {
      // Another show: selections and values refer to fixtures of the old one.
      for (const [key, b] of this.#buffers) {
        const had =
          b.selection.length > 0 || Object.keys(b.values).length > 0 || b.effects.size > 0;
        b.selection = [];
        b.stepSet = null;
        b.values = {};
        b.stamps.clear();
        b.effects.clear();
        b.effectStamps.clear();
        b.highlight = false;
        if (had)
          this.#bus.publish({
            topic: programmerTopic,
            data: this.#viewOf(b),
            actor: splitKey(key),
          });
      }
    }
    this.#showId = compiled.showId;
    this.#hold = false;
    if (this.#holdTimer) clearTimeout(this.#holdTimer);
    this.#holdTimer = null;
    // The engine remapped what it held by slot key, but indexes and values may differ now.
    this.sync(0, true);
    this.syncParked(compiled);
  }

  #viewOf(b: Buffer): ProgrammerBuffer {
    return {
      selection: [...b.selection],
      stepping: b.stepSet ? { index: b.stepIndex, total: b.stepSet.length } : null,
      values: structuredClone(b.values),
      effects: structuredClone([...b.effects.values()]),
      mode: b.mode,
      highlight: b.highlight,
    } as ProgrammerBuffer;
  }
}

function splitKey(key: string): { kind: string; id: string } {
  const i = key.indexOf(':');
  return { kind: key.slice(0, i), id: key.slice(i + 1) };
}
