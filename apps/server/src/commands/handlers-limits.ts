import {
  BeaconError,
  clashingRule,
  complianceFix,
  limitCreate,
  limitDelete,
  limitReorder,
  limitRuleSchema,
  limitUpdate,
  masterLimitSchema,
  masterLimitSet,
  newId,
} from '@beacon/core';
import type { CommandRegistry, LimitRule, LimitRuleDraft, LimitRuleId } from '@beacon/core';
import { holdCue, holdPreset } from '../limits/enforce.js';
import type { LimitCheck } from '../limits/enforce.js';
import { limitSetOf, readLimits } from '../limits/limits-service.js';
import type { ServerContext } from '../services.js';
import { limitCheckFor, openProgramSession, plural, writerFor } from './program-support.js';
import type { ProgramSession } from './program-support.js';

function requireRule(rules: readonly LimitRule[], id: string): LimitRule {
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw BeaconError.notFound('Limit not found', { ruleId: id });
  return rule;
}

function assertRuleValid(
  s: ProgramSession,
  rule: LimitRule,
  others: readonly LimitRule[],
  known: LimitRuleDraft['applyTo'] | null,
): void {
  const { fixtureIds, groupIds } = rule.applyTo;
  // Fixtures and groups deleted since the rule was made may stay in it.
  const found = s.rig.fixturesByIds(fixtureIds);
  const missing = [
    ...fixtureIds.filter((id) => !found.has(id) && !known?.fixtureIds.includes(id)),
    ...groupIds.filter((id) => !s.program.group(id) && !known?.groupIds.includes(id)),
  ];
  if (missing.length > 0) {
    throw BeaconError.notFound('Unknown fixture or group', { ids: missing.slice(0, 20) });
  }
  const rig = { fixtures: s.rig.fixtures(), groups: s.program.groups() };
  const clash = clashingRule(rule, others, rig);
  if (clash) {
    throw BeaconError.conflict(
      `This limit and "${clash.name}" cannot both be met: no value is allowed by both`,
      { ruleId: clash.id, ruleName: clash.name },
    );
  }
}

/** Bind the limit commands (docs/design/limits.md §11). */
export function registerLimitHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(limitCreate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const { rules } = readLimits(s.venueDb);
    const order = Math.max(-1, ...rules.map((r) => r.order)) + 1;
    const rule = limitRuleSchema.parse({ ...input.rule, id: newId<LimitRuleId>(), order });
    assertRuleValid(s, rule, rules, null);
    s.atomic(() => s.venueWriter.put('limit_rules', rule, null));
    ctx.recorder.summary = `Added the limit "${rule.name}"`;
    return rule;
  });

  registry.register(limitUpdate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const { rules } = readLimits(s.venueDb);
    const current = requireRule(rules, input.ruleId);
    const rule = limitRuleSchema.parse({ ...input.rule, id: current.id, order: current.order });
    assertRuleValid(s, rule, rules, current.applyTo);
    s.atomic(() => s.venueWriter.put('limit_rules', rule, current));
    ctx.recorder.summary = `Changed the limit "${rule.name}"`;
    return rule;
  });

  registry.register(limitDelete, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireRule(readLimits(s.venueDb).rules, input.ruleId);
    s.atomic(() => s.venueWriter.remove('limit_rules', [{ id: current.id, before: current }]));
    ctx.recorder.summary = `Deleted the limit "${current.name}"`;
    return { ruleId: current.id, deleted: true as const };
  });

  registry.register(limitReorder, (input, ctx) => {
    const s = openProgramSession(ctx);
    const { rules } = readLimits(s.venueDb);
    const ids = new Set<string>(input.ruleIds);
    if (ids.size !== input.ruleIds.length || ids.size !== rules.length) {
      throw BeaconError.validation('Give every limit once', [
        { path: ['ruleIds'], message: 'must list every limit once' },
      ]);
    }
    const next = input.ruleIds.map((id, order) => ({ ...requireRule(rules, id), order }));
    s.atomic(() =>
      s.venueWriter.putMany(
        'limit_rules',
        next.map((after) => ({ after, before: requireRule(rules, after.id) })),
      ),
    );
    ctx.recorder.summary = 'Reordered the limits';
    return next;
  });

  registry.register(masterLimitSet, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = readLimits(s.venueDb).masters.find((m) => m.id === input.master);
    if (input.master !== 'grand' && input.limit && !s.program.cuelist(input.master)) {
      throw BeaconError.notFound('Cuelist not found', { cuelistId: input.master });
    }
    const limit = input.limit
      ? masterLimitSchema.parse({ ...input.limit, id: input.master })
      : null;
    s.atomic(() => {
      if (limit) s.venueWriter.put('master_limits', limit, current ?? null);
      else if (current) {
        s.venueWriter.remove('master_limits', [{ id: current.id, before: current }]);
      }
    });
    ctx.recorder.summary = limit ? 'Changed a master limit' : 'Removed a master limit';
    return { limit };
  });

  registry.register(complianceFix, (input, ctx) => {
    const s = openProgramSession(ctx);
    const { rules } = readLimits(s.venueDb);
    if (input.ruleId !== undefined) requireRule(rules, input.ruleId);
    // The chosen rules restrict, whatever their mode; the others still count where they restrict.
    const fixing = rules.map((rule) =>
      input.ruleId === undefined || rule.id === input.ruleId
        ? { ...rule, mode: 'restrict' as const }
        : { ...rule, enabled: rule.enabled && rule.mode === 'restrict' },
    );
    const set = limitSetOf(s.venueDb, fixing);
    const check: LimitCheck = { ...limitCheckFor(ctx, s), set, exempt: false, keepUnfit: true };
    const all = input.cueIds === undefined && input.presetIds === undefined;
    const cueIds = new Set<string>(input.cueIds);
    const presetIds = new Set<string>(input.presetIds);
    const quiet: ServerContext = { ...ctx, limitHits: [] };
    const fixtures = s.rig.fixtures();
    const out = { cues: 0, presets: 0, values: 0 };
    s.atomic(() => {
      for (const preset of s.program.presets()) {
        if (!all && !presetIds.has(preset.id)) continue;
        const fixed = holdPreset(quiet, check, preset, null, fixtures);
        if (fixed === preset) continue;
        writerFor(s, preset.scope).put('presets', fixed, preset);
        out.presets++;
      }
      for (const cue of s.program.allCues()) {
        if (!all && !cueIds.has(cue.id)) continue;
        // Effects of presets run as the preset says: they stay on the list.
        const fixed = holdCue(quiet, { ...check, presets: () => new Map() }, cue, null);
        if (fixed === cue) continue;
        s.showWriter.put('cues', fixed, cue);
        out.cues++;
      }
    });
    out.values = quiet.limitHits.filter((hit) => hit.outcome === 'clamped').length;
    ctx.recorder.summary = `Fixed ${plural(out.values, 'value')} past a limit`;
    return out;
  });
}
