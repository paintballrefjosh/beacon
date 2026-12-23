import {
  breaks,
  checkEffect,
  effectSwing,
  expandPresetEffects,
  findBreaches,
  presetRefFixtures,
  presetRefsOf,
  resolveGroupFixtures,
} from '@beacon/core';
import type {
  AttributeValues,
  ComplianceItem,
  ComplianceWhere,
  EffectInstance,
  EffectTemplate,
  FixtureValues,
  LevelOf,
  Limits,
  PresetSource,
  LimitSet,
} from '@beacon/core';
import type { ProgramReader } from '../catalog/program.js';

export interface ComplianceInput {
  limits: Limits;
  set: LimitSet;
  program: ProgramReader;
  fixtures: readonly { id: string; profileId: string }[];
  levelOf: LevelOf;
  /** Every Live buffer that holds something. */
  live: readonly { who: string; values: FixtureValues; effects: readonly EffectInstance[] }[];
  masters: { grand: number; cuelists: ReadonlyMap<string, number> };
}

/** Everything in the open show that is past a limit now, or cannot be checked. */
export function findCompliance(input: ComplianceInput): ComplianceItem[] {
  const { set, program } = input;
  const items = new Map<string, ComplianceItem>();
  const groups = program.groups();
  const presets = program.presets();
  const presetById = new Map(presets.map((p) => [p.id as string, p]));
  const profileOf = new Map(input.fixtures.map((f) => [f.id, f.profileId]));
  const source: PresetSource = {
    preset: (id) => presetById.get(id),
    profileOf: (id) => profileOf.get(id),
  };

  const scan = (
    where: ComplianceWhere,
    place: string,
    values: Readonly<Record<string, AttributeValues>>,
    effects: readonly { effect: EffectTemplate; fromPreset: boolean }[],
    fixable: boolean,
  ) => {
    for (const [fixtureId, own] of Object.entries(values)) {
      for (const breach of findBreaches(set, fixtureId, own, source, input.levelOf)) {
        const id = `${place}|${breach.rule.id}|${breach.key}`;
        const item = items.get(id);
        if (item) {
          item.fixtureIds.push(fixtureId);
          if (breach.level < (item.low ?? 1)) item.low = breach.level;
          if (breach.level > (item.high ?? 0)) item.high = breach.level;
          continue;
        }
        items.set(id, {
          id,
          where,
          ruleId: breach.rule.id,
          ruleName: breach.rule.name,
          mode: breach.rule.mode,
          fixtureIds: [fixtureId],
          attribute: breach.key,
          low: breach.level,
          high: breach.level,
          allowed: breach.allowed,
          unchecked: false,
          fixable,
        });
      }
    }
    for (const { effect, fromPreset } of effects) {
      const { groupId, fixtureIds = [] } = effect.targets;
      const targets = [
        ...new Set([...(groupId ? resolveGroupFixtures(groupId, groups) : []), ...fixtureIds]),
      ];
      const { breaches, unchecked } = checkEffect(set, effect, targets);
      const swing = effectSwing(effect);
      const covered = targets.filter((id) => set.covers(id));
      for (const rule of [...breaches.map((b) => b.rule), ...unchecked]) {
        const breach = breaches.find((b) => b.rule === rule);
        const id = `${place}|${rule.id}|fx:${effect.id}`;
        items.set(id, {
          id,
          where,
          ruleId: rule.id,
          ruleName: rule.name,
          mode: rule.mode,
          fixtureIds: covered,
          attribute: typeof effect.attributes === 'string' ? effect.attributes : 'Effect',
          ...(breach && swing ? { low: swing.min, high: swing.max, allowed: breach.allowed } : {}),
          effectName: effect.name,
          unchecked: !breach,
          fixable: fixable && !fromPreset && breach !== undefined,
        });
      }
    }
  };
  const withPresetEffects = (values: FixtureValues, own: readonly EffectInstance[]) => {
    const refs = presetRefsOf(values);
    const given =
      refs.size === 0
        ? []
        : expandPresetEffects(refs, { presets: presetById }, presetRefFixtures(values));
    return [
      ...own.map((effect) => ({ effect, fromPreset: false })),
      ...given.map((p) => ({ effect: p.effect, fromPreset: true })),
    ];
  };

  if (!set.isEmpty) {
    for (const { who, values, effects } of input.live) {
      scan({ kind: 'live', who }, `live:${who}`, values, withPresetEffects(values, effects), false);
    }
    for (const preset of presets) {
      const values: Record<string, AttributeValues> = { ...preset.values.byFixture };
      const byProfile = preset.values.byProfile as Record<string, AttributeValues>;
      for (const f of input.fixtures) {
        const own = byProfile[f.profileId];
        if (own && !(f.id in values) && set.covers(f.id)) values[f.id] = own;
      }
      scan(
        { kind: 'preset', presetId: preset.id, name: preset.name, category: preset.category },
        `preset:${preset.id}`,
        values,
        (preset.effects ?? []).map((effect) => ({ effect, fromPreset: false })),
        true,
      );
    }
    for (const list of program.cuelists()) {
      for (const cue of program.cues(list.id)) {
        scan(
          {
            kind: 'cue',
            cueId: cue.id,
            number: cue.number,
            name: cue.name,
            cuelistId: list.id,
            cuelistName: list.name,
          },
          `cue:${cue.id}`,
          cue.values,
          withPresetEffects(cue.values, cue.effects),
          true,
        );
      }
    }
  }

  for (const limit of input.limits.masters) {
    const list = limit.id === 'grand' ? undefined : program.cuelist(limit.id);
    const level = limit.id === 'grand' ? input.masters.grand : input.masters.cuelists.get(limit.id);
    const range = { min: limit.min ?? 0, max: limit.max ?? 1 };
    if (level === undefined || !breaks(range, level)) continue;
    const name = list?.name ?? '';
    items.set(`master:${limit.id}`, {
      id: `master:${limit.id}`,
      where: { kind: 'master', master: limit.id, name },
      ruleId: limit.id,
      ruleName: name,
      mode: limit.mode,
      fixtureIds: [],
      attribute: 'Master',
      low: level,
      high: level,
      allowed: Math.min(range.max, Math.max(range.min, level)),
      unchecked: false,
      fixable: false,
    });
  }
  return [...items.values()];
}
