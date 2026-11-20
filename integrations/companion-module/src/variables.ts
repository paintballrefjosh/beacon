import type { CompanionVariableDefinitions, CompanionVariableValues } from '@companion-module/base';
import type { BeaconStore } from './store.js';

/** Cuelists 1..8 always get variables: the presets use them even before a show is open. */
export const PRESET_CUELISTS = 8;

const pct = (level: number): number => Math.round(level * 100);

/** The cuelist numbers that have variables: every cuelist of the show plus 1..8. */
export function variableCuelistNumbers(store: BeaconStore): number[] {
  const numbers = new Set<number>(store.cuelists().map((c) => c.number));
  for (let n = 1; n <= PRESET_CUELISTS; n++) numbers.add(n);
  return [...numbers].sort((a, b) => a - b);
}

export function cuelistVariableId(number: number, field: string): string {
  return `cuelist_${String(number)}_${field}`;
}

export const CUELIST_VARIABLE_FIELDS = [
  ['name', 'Name'],
  ['active_cue', 'Active cue number'],
  ['active_cue_name', 'Active cue name'],
  ['next_cue', 'Next cue number'],
  ['next_cue_name', 'Next cue name'],
  ['master', 'Master level (%)'],
] as const;

export function buildVariableDefinitions(store: BeaconStore): CompanionVariableDefinitions {
  const definitions: CompanionVariableDefinitions = {
    server_status: { name: 'Connection status' },
    show_name: { name: 'Open show name' },
    show_locked: { name: 'Show Lock (ON/OFF)' },
    show_locked_by: { name: 'Show Lock set by' },
    grand_master: { name: 'Grand Master level (%)' },
    blackout: { name: 'Blackout (ON/OFF)' },
    bpm: { name: 'Tempo (BPM)' },
  };
  for (const n of variableCuelistNumbers(store)) {
    for (const [field, label] of CUELIST_VARIABLE_FIELDS) {
      definitions[cuelistVariableId(n, field)] = { name: `Cuelist ${String(n)}: ${label}` };
    }
  }
  return definitions;
}

/** Values of the global variables. */
export function globalVariableValues(store: BeaconStore): CompanionVariableValues {
  return {
    server_status: store.statusText,
    show_name: store.showName,
    show_locked: store.showLock.locked ? 'ON' : 'OFF',
    show_locked_by: store.showLock.by?.displayName ?? '',
    grand_master: pct(store.grandMaster),
    blackout: store.blackout ? 'ON' : 'OFF',
    bpm: store.bpm === null ? '' : Math.round(store.bpm * 10) / 10,
  };
}

/** Values of the per-cuelist variables (empty strings for cuelists that do not exist). */
export function cuelistVariableValues(store: BeaconStore): CompanionVariableValues {
  const values: CompanionVariableValues = {};
  for (const n of variableCuelistNumbers(store)) {
    const info = store.byNumber(n);
    values[cuelistVariableId(n, 'name')] = info?.name ?? '';
    values[cuelistVariableId(n, 'active_cue')] = info?.activeCueNumber ?? '';
    values[cuelistVariableId(n, 'active_cue_name')] = info?.activeCueName ?? '';
    values[cuelistVariableId(n, 'next_cue')] = info?.nextCueNumber ?? '';
    values[cuelistVariableId(n, 'next_cue_name')] = info?.nextCueName ?? '';
    values[cuelistVariableId(n, 'master')] = info ? pct(info.master) : '';
  }
  return values;
}
