import { isEndedRef, isLinked, resolveGroupFixtures } from '@beacon/core';
import type {
  AttributeValues,
  EffectInstance,
  FixtureValues,
  Group,
  PresetSource,
} from '@beacon/core';
import { useMemo } from 'react';
import { useFixtureSelection } from '../state/selection.js';
import { useEditTarget } from './edit-target.js';
import { usePresetSource } from './preset-links.js';
import { useGroups } from './program.js';

/**
 * What is set on the selected fixtures, for the pools to mark (SPEC §10.2), like Fixture Controls
 * marks the attributes the target holds:
 *
 * - presets the edit target (the selected cue, or Live) uses for a selected fixture;
 * - the effects the edit target plays (Live's running ones, or a cue's) on a selected fixture
 *   (directly or through a group);
 * - groups that contain a selected fixture (nested groups included).
 *
 * Nothing is marked with no selection.
 */
export interface SelectionAssignments {
  presetIds: ReadonlySet<string>;
  effectIds: ReadonlySet<string>;
  groupIds: ReadonlySet<string>;
}

const NONE: SelectionAssignments = {
  presetIds: new Set(),
  effectIds: new Set(),
  groupIds: new Set(),
};

export function assignmentsOf(input: {
  selection: readonly string[];
  values: FixtureValues | undefined;
  effects: readonly EffectInstance[];
  groups: readonly Group[];
  presets?: PresetSource | undefined;
}): SelectionAssignments {
  if (input.selection.length === 0) return NONE;
  const selected = new Set(input.selection);
  const touches = (fixtureIds: readonly string[]) => fixtureIds.some((id) => selected.has(id));

  const presetIds = new Set<string>();
  const values: Readonly<Record<string, AttributeValues>> = input.values ?? {};
  for (const fixtureId of input.selection) {
    const own = values[fixtureId] ?? {};
    for (const value of Object.values(own)) {
      if (value.kind !== 'preset' || isEndedRef(value)) continue;
      // A preset whose values were all changed since is not "set" any more.
      const known = input.presets?.preset(value.presetId) ? input.presets : undefined;
      if (!known || isLinked(value, own, fixtureId, known)) presetIds.add(value.presetId);
    }
  }

  const groupIds = new Set<string>();
  for (const group of input.groups) {
    if (touches(resolveGroupFixtures(group.id, input.groups))) groupIds.add(group.id);
  }

  const effectIds = new Set<string>();
  for (const effect of input.effects) {
    const direct = effect.targets.fixtureIds ?? [];
    const viaGroup = effect.targets.groupId ? groupIds.has(effect.targets.groupId) : false;
    if (viaGroup || touches(direct)) effectIds.add(effect.id);
  }

  return { presetIds, effectIds, groupIds };
}

/** {@link assignmentsOf} for the current selection, edit target and Live. */
export function useSelectionAssignments(): SelectionAssignments {
  const selection = useFixtureSelection();
  const target = useEditTarget();
  const groups = useGroups();
  const values = target.values;
  const playing = target.playingEffects;
  const groupList = groups.data;
  const presets = usePresetSource();
  return useMemo(
    () =>
      assignmentsOf({
        selection,
        values,
        effects: playing.map((p) => p.effect),
        groups: groupList ?? [],
        presets,
      }),
    [selection, values, playing, groupList, presets],
  );
}
