import type {
  CompanionInputFieldDropdown,
  CompanionInputFieldNumber,
} from '@companion-module/base';
import type { BeaconStore, CuelistInfo } from './store.js';

/** Cuelist dropdown filled from the server's cuelists (a number can still be typed or driven by an expression). */
export function cuelistField(store: BeaconStore): CompanionInputFieldDropdown<'cuelist'> {
  const lists = store.cuelists();
  const choices = lists.map((c) => ({
    id: c.number,
    label: c.name ? `${String(c.number)}: ${c.name}` : String(c.number),
  }));
  return {
    id: 'cuelist',
    type: 'dropdown',
    label: 'Cuelist',
    tooltip: 'Cuelist number (as in Beacon). Pick one, or type a number.',
    choices,
    default: lists[0]?.number ?? 1,
    allowCustom: true,
    regex: '/^\\d+$/',
  };
}

/** An option value as text: numbers and strings only (other types are not valid option values here). */
function asText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

/** Option value (a dropdown id, or a typed/expression value) to a number, or throw a clear error. */
export function toNumber(value: unknown, what: string): number {
  const text = asText(value);
  const n = Number(text);
  if (text === '' || !Number.isFinite(n)) {
    throw new Error(`${what} must be a number (got "${text}")`);
  }
  return n;
}

/** Find the cuelist a button refers to, or throw a message for the Companion log. */
export function resolveCuelist(store: BeaconStore, value: unknown): CuelistInfo {
  const number = toNumber(value, 'Cuelist');
  const info = store.byNumber(number);
  if (!info) {
    throw new Error(
      store.cuelists().length === 0
        ? `Cuelist ${String(number)}: Beacon has no cuelists (is a show open?)`
        : `Cuelist ${String(number)} does not exist in the open show`,
    );
  }
  return info;
}

/** Look a cuelist up without throwing (feedbacks must not throw for a missing cuelist). */
export function findCuelist(store: BeaconStore, value: unknown): CuelistInfo | undefined {
  const text = asText(value);
  const n = Number(text);
  return text !== '' && Number.isFinite(n) ? store.byNumber(n) : undefined;
}

/** A 0..100 number field (a percentage) with the given id. */
export function percentField<K extends string>(
  id: K,
  label: string,
  def: number,
  min = 0,
): CompanionInputFieldNumber<K> {
  return { id, type: 'number', label, default: def, min, max: 100, step: 1, clampValues: true };
}
