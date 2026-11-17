import type { Fixture, FixtureProfile } from '@beacon/core';
import type { TranslationKey } from '../i18n/index.js';

/** The same value on every selected fixture, or "mixed". */
export type Common<T> = { mixed: false; value: T } | { mixed: true };

export function commonValue<T>(
  fixtures: readonly Fixture[],
  get: (fixture: Fixture) => T,
  same: (a: T, b: T) => boolean = (a, b) => a === b,
): Common<T> {
  const first = fixtures[0];
  if (!first) return { mixed: true };
  const value = get(first);
  return fixtures.every((f) => same(get(f), value)) ? { mixed: false, value } : { mixed: true };
}

export const sameTags = (a: readonly string[] | undefined, b: readonly string[] | undefined) => {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((tag, i) => tag === right[i]);
};

export type Axis = 'x' | 'y' | 'z';

/** The fields of the inspector. */
export type FieldKey =
  | 'name'
  | 'number'
  | 'position.x'
  | 'position.y'
  | 'position.z'
  | 'rotation.x'
  | 'rotation.y'
  | 'rotation.z'
  | 'panOffsetDeg'
  | 'tiltOffsetDeg'
  | 'notes'
  | 'tags';

export interface FieldError {
  key: TranslationKey;
  params?: Record<string, string | number>;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: FieldError };

const MAX_POSITION_M = 10_000;

function parseNumber(text: string, min: number, max: number): Parsed<number> {
  const trimmed = text.trim().replace(',', '.');
  const value = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(value)) {
    return { ok: false, error: { key: 'inspector.errors.number' } };
  }
  if (value < min || value > max) {
    return { ok: false, error: { key: 'inspector.errors.range', params: { min, max } } };
  }
  return { ok: true, value };
}

export interface ParseContext {
  /** Every fixture of the venue, to check number uniqueness. */
  all: readonly Fixture[];
  /** The fixtures being edited. */
  selected: readonly Fixture[];
}

/** Parse and validate what was typed into a text field. */
export function parseField(
  key: FieldKey,
  text: string,
  context: ParseContext,
): Parsed<number | string | string[] | null> {
  switch (key) {
    case 'name': {
      const name = text.trim();
      if (name === '') return { ok: false, error: { key: 'inspector.errors.nameEmpty' } };
      if (name.length > 200) return { ok: false, error: { key: 'inspector.errors.nameLong' } };
      return { ok: true, value: name };
    }
    case 'number': {
      const parsed = parseNumber(text, 1, 1_000_000);
      if (!parsed.ok) return parsed;
      if (!Number.isInteger(parsed.value)) {
        return { ok: false, error: { key: 'inspector.errors.integer' } };
      }
      const editing = new Set(context.selected.map((f) => f.id));
      const clash = context.all.find((f) => f.number === parsed.value && !editing.has(f.id));
      if (clash) {
        return {
          ok: false,
          error: {
            key: 'inspector.errors.numberTaken',
            params: { number: parsed.value, name: clash.name },
          },
        };
      }
      return parsed;
    }
    case 'position.x':
    case 'position.y':
    case 'position.z':
      return parseNumber(text, -MAX_POSITION_M, MAX_POSITION_M);
    case 'rotation.x':
    case 'rotation.y':
    case 'rotation.z':
      return parseNumber(text, -100_000, 100_000);
    case 'panOffsetDeg':
    case 'tiltOffsetDeg':
      return parseNumber(text, -100_000, 100_000);
    case 'notes': {
      if (text.length > 2000) return { ok: false, error: { key: 'inspector.errors.notesLong' } };
      return { ok: true, value: text.trim() === '' ? null : text };
    }
    case 'tags': {
      const tags = [
        ...new Set(
          text
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
        ),
      ];
      if (tags.some((tag) => tag.length > 50)) {
        return { ok: false, error: { key: 'inspector.errors.tagLong' } };
      }
      return { ok: true, value: tags.length === 0 ? null : tags };
    }
  }
}

/** One edit to apply to every selected fixture. */
export type InspectorEdit =
  | { kind: 'update'; changes: Record<string, unknown> }
  | {
      kind: 'move';
      position?: Partial<Record<Axis, number>>;
      rotation?: Partial<Record<Axis, number>>;
    };

/** The edit a field commit means. */
export function editFor(key: string, value: unknown): InspectorEdit {
  if (key.startsWith('position.')) {
    return { kind: 'move', position: { [key.slice(9)]: value as number } };
  }
  if (key.startsWith('rotation.')) {
    return { kind: 'move', rotation: { [key.slice(9)]: value as number } };
  }
  return { kind: 'update', changes: { [key]: value } };
}

/** The command and input for an edit on `ids`. */
export function commandFor(
  edit: InspectorEdit,
  ids: readonly string[],
): { name: 'fixture.update' | 'fixture.move'; input: unknown } {
  if (edit.kind === 'update') {
    return {
      name: 'fixture.update',
      input: { updates: ids.map((id) => ({ id, ...edit.changes })) },
    };
  }
  return {
    name: 'fixture.move',
    input: {
      moves: ids.map((id) => ({
        id,
        ...(edit.position ? { position: edit.position } : {}),
        ...(edit.rotation ? { rotation: edit.rotation } : {}),
      })),
    },
  };
}

/** "U1 · 1–4 (4 ch)" or `null` for an unpatched fixture. */
export function patchSummary(
  fixture: Fixture,
  profile: FixtureProfile | undefined,
): { universe: number; address: number; end: number | null; footprint: number | null } | null {
  if (!fixture.patch) return null;
  const mode = profile?.modes.find((m) => m.id === fixture.modeId);
  const footprint = mode?.footprint ?? null;
  return {
    universe: fixture.patch.universe,
    address: fixture.patch.address,
    end: footprint === null ? null : fixture.patch.address + footprint - 1,
    footprint,
  };
}

/** Display text of a number: no trailing noise, at most 3 decimals. */
export function formatNumber(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}
