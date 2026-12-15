import { parseAttributeKey } from '../attributes.js';
import { attributeFamily } from '../schemas/index.js';
import type {
  AttributeValue,
  AttributeValues,
  Fixture,
  FixtureProfile,
  Group,
  Preset,
} from '../schemas/index.js';
import { resolveColor } from './color.js';
import type { Diagnostic, DiagnosticRef } from './diagnostics.js';
import { buildSlotLayout } from './layout.js';
import type { SlotIndex } from './layout.js';
import { isEndedRef } from './preset-link.js';
import type { PresetRef, PresetSource } from './preset-link.js';
import type { ProgramSlot } from './types.js';

/** Maximum nesting of preset-in-preset references before resolution stops with an error. */
export const MAX_PRESET_DEPTH = 8;

/**
 * Everything value resolution needs: the show's fixtures/profiles/presets/groups and the slot
 * layout built from them. Build once per compile with {@link createProgramContext}.
 */
export interface ProgramContext {
  fixtures: ReadonlyMap<string, Fixture>;
  profiles: ReadonlyMap<string, FixtureProfile>;
  presets: ReadonlyMap<string, Preset>;
  groups: ReadonlyMap<string, Group>;
  slots: ProgramSlot[];
  index: SlotIndex;
}

export interface ProgramContextInput {
  fixtures: readonly Fixture[];
  profiles: readonly FixtureProfile[];
  groups?: readonly Group[];
  presets?: readonly Preset[];
}

/** Build a {@link ProgramContext} (and the slot layout inside it) from plain arrays. */
export function createProgramContext(input: ProgramContextInput): {
  ctx: ProgramContext;
  diagnostics: Diagnostic[];
} {
  const profiles = new Map(input.profiles.map((p) => [p.id as string, p]));
  const layout = buildSlotLayout(input.fixtures, profiles);
  return {
    ctx: {
      fixtures: new Map(input.fixtures.map((f) => [f.id as string, f])),
      profiles,
      presets: new Map((input.presets ?? []).map((p) => [p.id as string, p])),
      groups: new Map((input.groups ?? []).map((g) => [g.id as string, g])),
      slots: layout.slots,
      index: layout.index,
    },
    diagnostics: layout.diagnostics,
  };
}

/** Preset and profile lookups of a context, for the preset link helpers. */
export const presetSourceOf = (
  ctx: Pick<ProgramContext, 'presets' | 'fixtures'>,
): PresetSource => ({
  preset: (id) => ctx.presets.get(id),
  profileOf: (fixtureId) => ctx.fixtures.get(fixtureId)?.profileId,
});

/** Receives resolved slot values; later writes win. */
export interface ValueSink {
  set(slot: number, value: number): void;
}

export type Reporter = (diagnostic: Diagnostic) => void;

interface State {
  /** Preset ids being resolved, outermost first (cycle guard). */
  chain: readonly string[];
  ref: DiagnosticRef;
  report: Reporter;
}

const attributeName = (key: string): string => parseAttributeKey(key).attribute;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function applyCapability(
  sink: ValueSink,
  fixtureId: string,
  key: string,
  value: Extract<AttributeValue, { kind: 'capability' }>,
  ctx: ProgramContext,
  st: State,
): void {
  const slots = ctx.index.slotsForKey(fixtureId, key);
  let found = false;
  for (const slot of slots) {
    const channel = ctx.index.channelOf(slot);
    const cap = channel?.capabilities?.find((c) => c.id === value.id);
    if (!channel || !cap) continue;
    found = true;
    const position = clamp01(value.value ?? 0.5);
    const dmx = cap.dmxFrom + position * (cap.dmxTo - cap.dmxFrom);
    sink.set(slot, clamp01(dmx / (2 ** channel.resolution - 1)));
  }
  if (!found && slots.length > 0) {
    st.report({
      level: 'warning',
      message: `Capability "${value.id}" not found on ${key}`,
      ref: { ...st.ref, fixtureId },
    });
  }
}

function applyPreset(
  sink: ValueSink,
  fixtureId: string,
  key: string,
  link: PresetRef,
  ctx: ProgramContext,
  st: State,
): void {
  const { presetId, except } = link;
  if (isEndedRef(link)) return;
  const ref = { ...st.ref, fixtureId, presetId };
  const preset = ctx.presets.get(presetId);
  if (!preset) {
    st.report({ level: 'warning', message: `Preset ${presetId} not found`, ref });
    return;
  }
  if (st.chain.includes(presetId)) {
    st.report({
      level: 'error',
      message: `Preset "${preset.name}" references itself (cycle)`,
      ref,
    });
    return;
  }
  if (st.chain.length >= MAX_PRESET_DEPTH) {
    st.report({
      level: 'error',
      message: `Preset nesting deeper than ${MAX_PRESET_DEPTH} at "${preset.name}"`,
      ref,
    });
    return;
  }
  const fixture = ctx.fixtures.get(fixtureId);
  const byFixture = preset.values.byFixture as Record<string, AttributeValues | undefined>;
  const byProfile = preset.values.byProfile as Record<string, AttributeValues | undefined>;
  const values = byFixture[fixtureId] ?? (fixture ? byProfile[fixture.profileId] : undefined);
  if (!values) return; // the preset simply has nothing for this fixture
  const cell = parseAttributeKey(key).cell;
  const target: ValueSink =
    cell === undefined && !except
      ? sink
      : {
          set: (slot, v) => {
            if (cell !== undefined && ctx.index.cellOf(slot) !== cell) return;
            const attribute = ctx.slots[slot]?.attribute;
            if (except && attribute && except.includes(attributeFamily(attributeName(attribute)))) {
              return;
            }
            sink.set(slot, v);
          },
        };
  applyValues(target, fixtureId, values, ctx, { ...st, chain: [...st.chain, presetId] });
}

function applyValues(
  sink: ValueSink,
  fixtureId: string,
  values: AttributeValues,
  ctx: ProgramContext,
  st: State,
): void {
  // Tier 1: preset references (broadest), tier 2: color intents, tier 3: explicit values.
  // Later tiers overwrite earlier ones, so an explicit `ColorAdd_R` beats a color intent
  // which beats a preset, independent of key order.
  for (const key in values) {
    const v = values[key];
    if (v?.kind === 'preset') applyPreset(sink, fixtureId, key, v, ctx, st);
  }
  const model = ctx.index.colorModel(fixtureId);
  for (const key in values) {
    const v = values[key];
    if (v?.kind !== 'color') continue;
    const resolved = resolveColor(v.color, model, parseAttributeKey(key).cell);
    for (const attr in resolved) {
      const slot = ctx.index.slotByKey(fixtureId, attr);
      if (slot >= 0) sink.set(slot, resolved[attr] as number);
    }
  }
  for (const key in values) {
    const v = values[key];
    if (!v || v.kind === 'preset' || v.kind === 'color') continue;
    if (v.kind === 'raw') {
      const value = clamp01(v.value);
      for (const slot of ctx.index.slotsForKey(fixtureId, key)) sink.set(slot, value);
    } else {
      applyCapability(sink, fixtureId, key, v, ctx, st);
    }
  }
}

/**
 * Internal entry point used by the compiler: resolve one fixture's attribute values into a
 * sink. An unknown fixture reports a warning once per call and writes nothing.
 */
export function resolveFixtureInto(
  sink: ValueSink,
  fixtureId: string,
  values: AttributeValues,
  ctx: ProgramContext,
  report: Reporter,
  ref: DiagnosticRef = {},
): void {
  if (!ctx.index.hasFixture(fixtureId)) {
    report({
      level: 'warning',
      message: `Unknown fixture ${fixtureId} (deleted, or its profile/mode is missing)`,
      ref: { ...ref, fixtureId },
    });
    return;
  }
  applyValues(sink, fixtureId, values, ctx, { chain: [], ref, report });
}

/**
 * Resolve one fixture's attribute values to normalized slot values (slot index → 0..1).
 *
 * - `raw`: written to every slot the key addresses (bare key = all cells, `Attr.N` = cell N).
 * - `capability`: looks the capability up by id on each addressed channel; the value positions
 *   within its DMX range (default midpoint), normalized by `2^resolution - 1`. Unknown id is
 *   skipped with a warning.
 * - `color`: {@link resolveColor} with the fixture's color model. The key is only a label
 *   (convention: `COLOR_ATTRIBUTE`); a `.N` suffix restricts it to cell N.
 * - `preset`: expands the preset (`byFixture[fixtureId]`, else `byProfile[profileId]`),
 *   applying everything it holds (its category only organizes it) and nesting
 *   up to {@link MAX_PRESET_DEPTH}. Missing presets and cycles are skipped with a diagnostic.
 *   Families in `except` are left out (the fixture was unlinked for them).
 *   A `.N` suffix on the key restricts the preset's effect to cell N.
 *
 * Precedence within one call: presets < color < explicit raw/capability values.
 * Unknown fixtures and attributes the fixture does not have are skipped.
 */
export function resolveAttributeValues(
  fixtureId: string,
  values: AttributeValues,
  ctx: ProgramContext,
  diagnostics?: Diagnostic[],
  ref?: DiagnosticRef,
): Map<number, number> {
  const out = new Map<number, number>();
  resolveFixtureInto(
    out,
    fixtureId,
    values,
    ctx,
    (d) => {
      diagnostics?.push(d);
    },
    ref,
  );
  return out;
}
