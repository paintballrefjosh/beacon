import {
  attributeCategory,
  cueRecordSchema,
  newId,
  parseAttributeKey,
  suggestCueNumber,
} from '@beacon/core';
import type { CueRecord, EffectInstance, FixtureValues } from '@beacon/core';

/**
 * Copy, cut and paste of cues, and the numbering of a cue that is dragged somewhere else. The
 * pure parts live here so they can be tested without a panel.
 */

/** The groups of attributes Paste Special can take apart (Control attributes count as Beam). */
export const PASTE_FAMILIES = ['intensity', 'color', 'position', 'beam'] as const;
export type PasteFamily = (typeof PASTE_FAMILIES)[number];

export function familyOf(attributeKey: string): PasteFamily {
  switch (attributeCategory(parseAttributeKey(attributeKey).attribute)) {
    case 'Intensity':
      return 'intensity';
    case 'Color':
      return 'color';
    case 'Position':
      return 'position';
    default:
      return 'beam';
  }
}

/** A copied cue: its data, and where it came from (links only survive inside their cuelist). */
export interface ClipCue {
  sourceCuelistId: string;
  cue: CueRecord;
}

export interface Clipboard {
  cues: readonly ClipCue[];
  /**
   * Copied from the Live tab: one synthesized cue that holds Live's values and effects and
   * nothing else (no timing, trigger, link, mark or mode). Pasting it MERGES those values into
   * the selected cues (or makes a new cue when none is selected) instead of replacing a cue.
   */
  live?: boolean;
}

export function clipFrom(cues: readonly CueRecord[]): Clipboard {
  return { cues: cues.map((cue) => ({ sourceCuelistId: cue.cuelistId, cue })) };
}

/** A clip of what Live holds: a synthesized cue of its values and effects (see `Clipboard.live`). */
export function clipFromLive(values: FixtureValues, effects: readonly EffectInstance[]): Clipboard {
  const cue = cueRecordSchema.parse({
    id: newId(),
    cuelistId: newId(),
    number: '1',
    name: 'Live',
    mode: 'tracking',
    values: structuredClone(values),
    effects: structuredClone([...effects]),
  });
  return { cues: [{ sourceCuelistId: cue.cuelistId, cue }], live: true };
}

/** Which parts of the copied cues Paste Special applies. */
export interface PasteParts {
  fade: boolean;
  /** The trigger: Go, Follow or Wait (a timecode trigger comes along as it is). */
  trigger: boolean;
  link: boolean;
  mark: boolean;
  mode: boolean;
  /** The name and the notes. */
  text: boolean;
  effects: boolean;
  families: Record<PasteFamily, boolean>;
}

export const ALL_PARTS: PasteParts = {
  fade: true,
  trigger: true,
  link: true,
  mark: true,
  mode: true,
  text: true,
  effects: true,
  families: { intensity: true, color: true, position: true, beam: true },
};

export const NO_PARTS: PasteParts = {
  fade: false,
  trigger: false,
  link: false,
  mark: false,
  mode: false,
  text: false,
  effects: false,
  families: { intensity: false, color: false, position: false, beam: false },
};

/** What a Live clip can carry: the fixture value families and effects, no cue properties. */
export const LIVE_PARTS: PasteParts = { ...NO_PARTS, effects: true, families: ALL_PARTS.families };

/** `parts` cut down to what a Live clip carries (`null`, Paste: all of it). */
export function liveParts(parts: PasteParts | null): PasteParts {
  if (parts === null) return LIVE_PARTS;
  return { ...NO_PARTS, effects: parts.effects, families: { ...parts.families } };
}

export function anyPart(parts: PasteParts): boolean {
  return (
    parts.fade ||
    parts.trigger ||
    parts.link ||
    parts.mark ||
    parts.mode ||
    parts.text ||
    parts.effects ||
    PASTE_FAMILIES.some((family) => parts.families[family])
  );
}

/** The values of `source` that belong to the chosen families. */
function valuesOfFamilies(
  source: FixtureValues,
  families: Record<PasteFamily, boolean>,
): FixtureValues {
  const out: FixtureValues = {};
  for (const [fixtureId, attributes] of Object.entries(source)) {
    const kept = Object.entries(attributes).filter(([key]) => families[familyOf(key)]);
    if (kept.length > 0) out[fixtureId as keyof FixtureValues] = Object.fromEntries(kept);
  }
  return out;
}

/** `target` with the chosen families replaced by those of `source` (others stay as they are). */
export function mergeFamilies(
  target: FixtureValues,
  source: FixtureValues,
  families: Record<PasteFamily, boolean>,
): FixtureValues {
  const out: FixtureValues = {};
  for (const [fixtureId, attributes] of Object.entries(target)) {
    const kept = Object.entries(attributes).filter(([key]) => !families[familyOf(key)]);
    if (kept.length > 0) out[fixtureId as keyof FixtureValues] = Object.fromEntries(kept);
  }
  for (const [fixtureId, attributes] of Object.entries(valuesOfFamilies(source, families))) {
    const id = fixtureId as keyof FixtureValues;
    out[id] = { ...out[id], ...attributes };
  }
  return out;
}

/** The copy's effects get new ids, so they are not the same effect as the original's. */
function freshEffects(effects: CueRecord['effects']): CueRecord['effects'] {
  return effects.map((effect) => ({ ...effect, id: newId() }));
}

/** The pieces of a cue a paste carries, as `cue.create` takes them. */
function insertionOf(clip: ClipCue, cuelistId: string, parts: PasteParts | null) {
  const { cue } = clip;
  const has = (key: 'fade' | 'trigger' | 'link' | 'mark' | 'mode' | 'text' | 'effects') =>
    parts === null || parts[key];
  const sameList = clip.sourceCuelistId === cuelistId;
  const families = parts?.families ?? ALL_PARTS.families;
  const values = valuesOfFamilies(cue.values, families);
  return {
    ...(has('text') ? { name: cue.name } : {}),
    ...(has('text') && cue.notes !== undefined ? { notes: cue.notes } : {}),
    ...(has('mode') ? { mode: cue.mode } : {}),
    ...(Object.keys(values).length > 0 ? { values } : {}),
    ...(has('effects') ? { effects: freshEffects(cue.effects) } : {}),
    ...(has('effects') && sameList && cue.stopEffects ? { stopEffects: cue.stopEffects } : {}),
    ...(has('fade') ? { timing: cue.timing } : {}),
    ...(has('trigger') ? { trigger: cue.trigger } : {}),
    ...(has('link') && sameList && cue.link ? { link: cue.link } : {}),
    ...(has('mark') ? { markEnabled: cue.markEnabled } : {}),
  };
}

/** What changes on an existing cue when `clip` is pasted onto it with Paste Special. */
function changeOf(target: CueRecord, clip: ClipCue, parts: PasteParts) {
  const { cue } = clip;
  const sameList = clip.sourceCuelistId === target.cuelistId;
  const touchesValues = PASTE_FAMILIES.some((family) => parts.families[family]);
  return {
    cueId: target.id,
    ...(parts.text ? { name: cue.name, notes: cue.notes ?? null } : {}),
    ...(parts.mode ? { mode: cue.mode } : {}),
    ...(touchesValues ? { values: mergeFamilies(target.values, cue.values, parts.families) } : {}),
    ...(parts.effects
      ? {
          effects: freshEffects(cue.effects),
          stopEffects: sameList && cue.stopEffects ? cue.stopEffects : null,
        }
      : {}),
    ...(parts.fade ? { timing: { fadeSec: cue.timing.fadeSec } } : {}),
    ...(parts.trigger ? { trigger: cue.trigger } : {}),
    // A link only means something inside its own cuelist, and never to the cue itself.
    ...(parts.link
      ? { link: sameList && cue.link && cue.link.cueId !== target.id ? cue.link : null }
      : {}),
    ...(parts.mark ? { markEnabled: cue.markEnabled } : {}),
  };
}

export interface PasteRequest {
  cuelistId: string;
  clip: Clipboard;
  /** `null`: Paste (new cues with everything). Else Paste Special with these parts. */
  parts: PasteParts | null;
  /** The cues Paste Special writes onto; none makes it add new cues with just those parts. */
  targets: readonly CueRecord[];
  /** Where new cues go: after this cue (else at the end of the cuelist). */
  afterCueId: string | null;
}

/** The input of `cue.paste` for a request, or `null` when there is nothing to do. */
export function buildPaste(request: PasteRequest) {
  const { clip, parts, targets, cuelistId } = request;
  if (clip.cues.length === 0) return null;
  if (parts !== null && !anyPart(parts)) return null;
  if (parts !== null && targets.length > 0) {
    return {
      cuelistId,
      update: targets.map((target, index) =>
        changeOf(target, clip.cues[index % clip.cues.length] as ClipCue, parts),
      ),
    };
  }
  return {
    cuelistId,
    ...(request.afterCueId ? { afterCueId: request.afterCueId } : {}),
    insert: clip.cues.map((entry) => insertionOf(entry, cuelistId, parts)),
  };
}

/** What pasting a Live clip does: merge into cues that exist, or make a new cue. */
export type LivePaste =
  | {
      kind: 'merge';
      input: {
        cueIds: string[];
        values: FixtureValues;
        effects?: EffectInstance[];
      };
    }
  | { kind: 'new'; input: NonNullable<ReturnType<typeof buildPaste>> };

/**
 * Paste (`parts` null) or Paste Special of a Live clip. With cues selected the values are merged
 * into them (everything else in a cue stays); with none a new cue holding just those values is
 * added after `afterCueId`. `null` when there is nothing to paste.
 */
export function buildLivePaste(request: PasteRequest & { selected: readonly CueRecord[] }) {
  const parts = liveParts(request.parts);
  if (!anyPart(parts) || request.clip.cues.length === 0) return null;
  const { cue } = request.clip.cues[0] as ClipCue;
  if (request.selected.length === 0) {
    const input = buildPaste({ ...request, parts, targets: [] });
    return input ? ({ kind: 'new', input } satisfies LivePaste) : null;
  }
  const values = valuesOfFamilies(cue.values, parts.families);
  const effects = parts.effects ? freshEffects(cue.effects) : [];
  if (Object.keys(values).length === 0 && effects.length === 0) return null;
  return {
    kind: 'merge',
    input: {
      cueIds: request.selected.map((c) => c.id),
      values,
      ...(effects.length > 0 ? { effects } : {}),
    },
  } satisfies LivePaste;
}

// ---- moving a cue ---------------------------------------------------------------------------

export interface MovePlan {
  /** The cue's new number, or `null` when no number fits between its new neighbours. */
  number: string | null;
  /** The cue is already where it was dropped. */
  unchanged: boolean;
  /** The cue it goes after (`null`: to the start). */
  afterNumber: string | null;
}

/**
 * Where to number a cue that is dropped before or after another one: strictly between its new
 * neighbours (3 and 4 give 3.5), keeping its place when it is dropped where it already is.
 */
export function planMove(
  cues: readonly { id: string; number: string }[],
  movedId: string,
  targetId: string,
  position: 'before' | 'after',
): MovePlan {
  const others = cues.filter((cue) => cue.id !== movedId);
  const targetIndex = others.findIndex((cue) => cue.id === targetId);
  if (targetIndex < 0 || !cues.some((cue) => cue.id === movedId)) {
    return { number: null, unchanged: true, afterNumber: null };
  }
  const insertAt = position === 'before' ? targetIndex : targetIndex + 1;
  const originalIndex = cues.findIndex((cue) => cue.id === movedId);
  const unchanged = insertAt === originalIndex;
  const afterNumber = insertAt === 0 ? null : (others[insertAt - 1]?.number ?? null);
  const number = unchanged
    ? null
    : suggestCueNumber(
        others.map((cue) => cue.number),
        afterNumber,
      );
  return { number, unchanged, afterNumber };
}

/** The same plan for "one place up / down" (Alt+Up / Alt+Down). */
export function planStep(
  cues: readonly { id: string; number: string }[],
  movedId: string,
  direction: -1 | 1,
): (MovePlan & { targetId: string; position: 'before' | 'after' }) | null {
  const index = cues.findIndex((cue) => cue.id === movedId);
  const neighbour = cues[index + direction];
  if (index < 0 || !neighbour) return null;
  const position = direction < 0 ? 'before' : 'after';
  return { ...planMove(cues, movedId, neighbour.id, position), targetId: neighbour.id, position };
}
