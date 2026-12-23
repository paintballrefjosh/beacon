import {
  breaks,
  checkEffect,
  effectFixtures,
  effectsInCues,
  findBreaches,
  plainValues,
  runningEffects,
  trackedInCues,
  valuesOver,
} from '@beacon/core';
import type {
  AttributeValues,
  ComplianceAccepted,
  ComplianceItem,
  ComplianceWhere,
  CueEffect,
  EffectBreach,
  EffectInstance,
  EffectTemplate,
  FixtureValues,
  LimitRig,
  LimitRule,
  Limits,
  Preset,
  PresetSource,
  LimitSet,
} from '@beacon/core';
import type { ProgramReader } from '../catalog/program.js';
import { openProgramReader } from '../commands/program-support.js';
import type { Services } from '../services.js';
import { limitSetOf, readAccepted } from './limits-service.js';

export interface ComplianceInput {
  limits: Limits;
  set: LimitSet;
  program: ProgramReader;
  fixtures: readonly { id: string; profileId: string }[];
  rig: LimitRig;
  /** Lines an admin accepted as they were. */
  accepted?: readonly ComplianceAccepted[];
  /** Every Live buffer that holds something. */
  live: readonly { who: string; values: FixtureValues; effects: readonly EffectInstance[] }[];
  /** What the running cues give a fixture: what effects in Live run over. */
  cueValues?: (fixtureId: string) => AttributeValues;
  masters: { grand: number; cuelists: ReadonlyMap<string, number> };
}

type ScannedEffect = Pick<CueEffect, 'presetId' | 'tracked'> & { effect: EffectTemplate };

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
    effects: readonly ScannedEffect[],
    fixable: boolean,
    more: {
      preset?: Preset;
      under?: (fixtureId: string) => AttributeValues | undefined;
      /** All a fixture is set to under the effects. */
      ground?: (fixtureId: string) => AttributeValues | undefined;
    } = {},
  ) => {
    const { preset, under } = more;
    for (const [fixtureId, own] of Object.entries(values)) {
      const breaches = findBreaches(set, {
        fixtureId,
        values: own,
        source,
        rig: input.rig,
        ...(preset ? { preset: { approved: preset.approved !== undefined } } : {}),
        ...(under ? { under: () => under(fixtureId) } : {}),
      });
      for (const breach of breaches) {
        const { constraint, approvedPresetsMayExceed } = breach.rule;
        const giver = preset?.id ?? breach.presetId;
        const approvable =
          approvedPresetsMayExceed && constraint.kind !== 'presetsOnly' ? giver : undefined;
        const id = `${place}|${breach.rule.id}|${breach.key}`;
        const item = items.get(id);
        if (item) {
          if (item.fixtureIds.at(-1) !== fixtureId) item.fixtureIds.push(fixtureId);
          if (breach.level !== undefined) {
            if (breach.level < (item.low ?? 1)) item.low = breach.level;
            if (breach.level > (item.high ?? 0)) item.high = breach.level;
          }
          if (breach.found !== undefined && !item.found?.includes(breach.found)) {
            item.found?.push(breach.found);
          }
          if (item.approvable !== approvable) delete item.approvable;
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
          ...(breach.level !== undefined ? { low: breach.level, high: breach.level } : {}),
          ...(breach.allowed !== undefined ? { allowed: breach.allowed } : {}),
          ...(constraint.kind !== 'range' ? { constraint: constraint.kind } : {}),
          ...(breach.found !== undefined ? { found: [breach.found] } : {}),
          ...(constraint.kind === 'colors' ? { only: constraint.allowed.map((c) => c.name) } : {}),
          ...(approvable !== undefined ? { approvable } : {}),
          unchecked: false,
          // A function, or a value that must come from a preset, has nothing to be set to.
          fixable: fixable && (constraint.kind === 'range' || constraint.kind === 'colors'),
        });
      }
    }
    const ground =
      more.ground ??
      ((id: string) => valuesOver(under?.(id), plainValues(values[id] ?? {}, id, source)));
    for (const { effect, presetId, tracked } of effects) {
      const giver = preset ?? (presetId === undefined ? undefined : presetById.get(presetId));
      const { breaches, unchecked } = checkEffect(set, effect, effectFixtures(effect, groups), {
        rig: input.rig,
        under: ground,
        ...(giver
          ? {
              preset: {
                approved: giver.approved !== undefined,
                ...(preset ? {} : { category: giver.category }),
              },
            }
          : {}),
      });
      const found: { rule: LimitRule; fixtureIds: string[]; breach?: EffectBreach }[] = [
        ...breaches.map((breach) => ({ ...breach, breach })),
        ...unchecked,
      ];
      for (const { rule, fixtureIds, breach } of found) {
        const { constraint } = rule;
        // Listed with the cue that starts it.
        if (tracked && constraint.kind === 'presetsOnly') continue;
        const id = `${place}|${rule.id}|fx:${effect.id}`;
        const can =
          constraint.kind === 'range' ||
          (constraint.kind === 'colors' && effect.kind === 'color-chase');
        items.set(id, {
          id,
          where,
          ruleId: rule.id,
          ruleName: rule.name,
          mode: rule.mode,
          fixtureIds,
          attribute: typeof effect.attributes === 'string' ? effect.attributes : 'Effect',
          ...(breach?.allowed !== undefined
            ? { low: breach.low, high: breach.high, allowed: breach.allowed }
            : {}),
          ...(breach && constraint.kind !== 'range' ? { constraint: constraint.kind } : {}),
          ...(breach?.found ? { found: breach.found } : {}),
          ...(constraint.kind === 'colors' ? { only: constraint.allowed.map((c) => c.name) } : {}),
          ...(breach && giver && rule.approvedPresetsMayExceed && constraint.kind !== 'presetsOnly'
            ? { approvable: giver.id }
            : {}),
          effectName: effect.name,
          unchecked: !breach,
          fixable: fixable && presetId === undefined && !tracked && breach !== undefined && can,
        });
      }
    }
  };
  const running = (values: FixtureValues, own: readonly EffectInstance[]) =>
    runningEffects(values, own, presetById);

  if (!set.isEmpty) {
    for (const { who, values, effects } of input.live) {
      scan({ kind: 'live', who }, `live:${who}`, values, running(values, effects), false, {
        ...(input.cueValues ? { under: input.cueValues } : {}),
      });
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
        (preset.effects ?? []).map((effect) => ({ effect })),
        true,
        { preset },
      );
    }
    for (const list of program.cuelists()) {
      const cues = program.cues(list.id);
      const underCue = trackedInCues({ ...list, cues }, source);
      const running = effectsInCues({ ...list, cues }, source, groups, presetById);
      for (const [index, cue] of cues.entries()) {
        const { effects, under: ground } = running(index);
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
          effects,
          true,
          { under: underCue(index), ground },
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
  for (const own of input.accepted ?? []) {
    const item = items.get(own.id);
    if (item && stillAsAccepted(item, own)) {
      item.accepted = { note: own.note, by: own.by, at: own.at };
    }
  }
  return [...items.values()];
}

/** Only cues and presets are stored, so only what is in them can be accepted. */
export const isAcceptable = (item: ComplianceItem): boolean =>
  item.where.kind === 'cue' || item.where.kind === 'preset';

/** Does a line go no further past the limit than when it was accepted? */
function stillAsAccepted(item: ComplianceItem, own: ComplianceAccepted): boolean {
  const { allowed } = item;
  const past = ({ low, high }: { low?: number | undefined; high?: number | undefined }) =>
    allowed === undefined || low === undefined || high === undefined
      ? 0
      : Math.max(Math.abs(low - allowed), Math.abs(high - allowed));
  return (
    item.fixtureIds.every((id) => own.fixtureIds.includes(id)) &&
    past(item) <= past(own) + 1e-6 &&
    (item.found ?? []).every((found) => own.found?.includes(found))
  );
}

/** What is past a limit in the open show; `rules` checks other rules than the venue's. */
export function currentCompliance(
  services: Services,
  rules?: readonly LimitRule[],
): ComplianceItem[] {
  const { program, rig, venueId, showId } = openProgramReader(services);
  services.program.ensureFresh();
  const { limits } = services;
  return findCompliance({
    limits: rules ? { rules: [...rules], masters: [] } : limits.limits,
    set: rules ? limitSetOf(services.catalog.venues.handle(venueId), rules) : limits.set,
    program,
    fixtures: rig.fixtures(),
    rig: limits.rig,
    ...(rules ? {} : { accepted: readAccepted(services.catalog.shows.handle(showId)) }),
    live: services.programmer.liveContents(),
    cueValues: services.playback.cueValues(),
    masters: {
      grand: services.live.grandMaster,
      cuelists: new Map(
        services.playback.snapshot().cuelists.map((list) => [list.cuelistId, list.master]),
      ),
    },
  });
}
