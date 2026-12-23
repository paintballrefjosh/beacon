import { randomBytes } from 'node:crypto';
import {
  BeaconError,
  presetRefValues,
  canNestGroup,
  effectCreate,
  effectDelete,
  effectTemplateSchema,
  effectUpdate,
  groupCreate,
  groupDelete,
  groupDuplicate,
  groupIconMove,
  groupIconPlace,
  groupIconRemove,
  groupRecord,
  groupSchema,
  groupUpdate,
  lowestFreeNumber,
  mergeKeyedValues,
  newId,
  patchFixtureValues,
  patchProfileValues,
  BUILTIN_PRESET_CATEGORY_IDS,
  presetCategoryCreate,
  presetCategoryDelete,
  presetCategoryReorder,
  presetCategorySchema,
  presetCategoryUpdate,
  presetDelete,
  presetDuplicate,
  presetRecord,
  presetSchema,
  presetUpdate,
  sortFamilies,
} from '@beacon/core';
import type {
  AttributeValues,
  CommandRegistry,
  EffectId,
  EffectInstance,
  EffectTemplate,
  FixtureValues,
  Group,
  GroupId,
  GroupMember,
  Preset,
  PresetCategory,
  PresetCategoryId,
  PresetId,
  ProfileValues,
} from '@beacon/core';
import { mergeEffectsById } from '../playback/values.js';
import type { ServerContext } from '../services.js';
import {
  assertFixturesExist,
  findPresetReferences,
  openProgramSession,
  plural,
  writerFor,
} from './program-support.js';
import type { ProgramSession } from './program-support.js';
import { listSome } from './rig-support.js';

// ---- groups ----------------------------------------------------------------------------

function assertGroupNumberFree(s: ProgramSession, number: number, exceptId?: string): void {
  const other = s.program.groupByNumber(number);
  if (other && other.id !== exceptId) {
    throw BeaconError.conflict(`Group number ${number} is used by "${other.name}"`, {
      number,
      groupId: other.id,
    });
  }
}

function requireGroup(s: ProgramSession, id: string): Group {
  const group = s.program.group(id);
  if (!group) throw BeaconError.notFound('Group not found', { groupId: id });
  return group;
}

/** How long consecutive `group.iconMove` calls on the same icons merge into one undo step. */
export const GROUP_ICON_MOVE_COALESCE_MS = 1000;

const groupLabel = (g: Pick<Group, 'number' | 'name'>): string => `group ${g.number} "${g.name}"`;

/**
 * The member list a create/update asked for: `members`, or `fixtureIds` as fixtures-only
 * members. `undefined` when neither was given.
 */
function requestedMembers(input: {
  fixtureIds?: readonly string[] | undefined;
  members?: readonly GroupMember[] | undefined;
}): GroupMember[] | undefined {
  if (input.fixtureIds !== undefined && input.members !== undefined) {
    throw BeaconError.validation('Give fixtureIds or members, not both', [
      { path: ['members'], message: 'give fixtureIds or members, not both' },
    ]);
  }
  if (input.members !== undefined) return [...input.members];
  return input.fixtureIds?.map((fixtureId) => ({ fixtureId }) as GroupMember);
}

/**
 * Members of a group must exist and must not make a loop: a group cannot list itself, nor a
 * group that (at any depth) lists it. `groupId` is `null` for a group that does not exist yet.
 */
function assertMembersValid(
  s: ProgramSession,
  groupId: string | null,
  members: readonly GroupMember[],
): void {
  assertFixturesExist(
    s,
    members.flatMap((m) => ('fixtureId' in m ? [m.fixtureId] : [])),
  );
  const childIds = members.flatMap((m) => ('groupId' in m ? [m.groupId] : []));
  if (childIds.length === 0) return;
  const all = s.program.groups();
  const byId = new Map(all.map((g) => [g.id as string, g]));
  const missing = childIds.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    throw BeaconError.notFound(
      `Unknown group${missing.length === 1 ? '' : 's'}: ${listSome(missing)}`,
      { ids: missing },
    );
  }
  if (groupId === null) return;
  for (const childId of childIds) {
    if (!canNestGroup(groupId, childId, byId)) {
      const child = byId.get(childId) as Group;
      throw BeaconError.validation(
        childId === groupId
          ? 'A group cannot contain itself'
          : `Group "${child.name}" already contains this group, so it cannot be put inside it`,
        [{ path: ['members'], message: 'a group cannot contain itself, directly or indirectly' }],
      );
    }
  }
}

// ---- presets ---------------------------------------------------------------------------

function requirePreset(s: ProgramSession, id: string): Preset {
  const preset = s.program.preset(id);
  if (!preset) throw BeaconError.notFound('Preset not found', { presetId: id });
  return preset;
}

function assertPresetNumberFree(
  s: ProgramSession,
  scope: 'venue' | 'show',
  category: PresetCategoryId,
  number: number,
  exceptId?: string,
): void {
  const other = s.program.presetByNumber(scope, category, number);
  if (other && other.id !== exceptId) {
    throw BeaconError.conflict(
      `${category} preset number ${number} (${scope}) is used by "${other.name}"`,
      { number, presetId: other.id },
    );
  }
}

/**
 * Preset values are plain values for fixtures and profiles that exist in the venue. A preset
 * cannot reference another preset (that would allow cycles).
 */
function assertPresetValuesValid(
  s: ProgramSession,
  values: { byFixture?: FixtureValues | undefined; byProfile?: ProfileValues | undefined },
): void {
  const byFixture = values.byFixture ?? {};
  assertFixturesExist(s, Object.keys(byFixture));
  const unknownProfiles = Object.keys(values.byProfile ?? {}).filter((id) => !s.rig.profile(id));
  if (unknownProfiles.length > 0) {
    throw BeaconError.notFound(`Unknown profile: ${listSome(unknownProfiles)}`, {
      ids: unknownProfiles,
    });
  }
  const nested = [...Object.values(byFixture), ...Object.values(values.byProfile ?? {})].some(
    (attrs) => Object.values(attrs).some((v) => v.kind === 'preset'),
  );
  if (nested) {
    throw BeaconError.validation('A preset cannot reference another preset', [
      { path: ['values'], message: 'preset values must not contain preset references' },
    ]);
  }
}

function requireCategory(s: ProgramSession, id: string): PresetCategory {
  const category = s.program.presetCategory(id);
  if (!category) throw BeaconError.notFound('Preset category not found', { categoryId: id });
  return category;
}

const presetLabel = (
  p: Pick<Preset, 'category' | 'number' | 'name'>,
  categoryName?: string,
): string => `${categoryName ?? p.category} preset ${p.number} "${p.name}"`;

/** The category a preset is recorded into; custom ones only hold show presets. */
function requireCategoryFor(
  s: ProgramSession,
  id: string,
  scope: 'venue' | 'show' | undefined,
): { category: PresetCategory; scope: 'venue' | 'show' } {
  const category = s.program.presetCategory(id);
  if (!category) throw BeaconError.notFound('Preset category not found', { categoryId: id });
  const builtin = BUILTIN_PRESET_CATEGORY_IDS.includes(category.id);
  const effective = scope ?? (category.id === 'Position' ? 'venue' : 'show');
  if (effective === 'venue' && !builtin) {
    throw BeaconError.validation(`"${category.name}" only holds show presets`, [
      { path: ['scope'], message: 'custom categories cannot hold venue presets' },
    ]);
  }
  return { category, scope: effective };
}

export interface SavePresetInput {
  category: PresetCategoryId;
  scope?: 'venue' | 'show' | undefined;
  number?: number | undefined;
  name?: string | undefined;
  merge: boolean;
  byFixture: FixtureValues;
  byProfile: ProfileValues;
  /**
   * An FX preset's effects. `undefined` leaves the preset's effects alone; an array replaces
   * them (merged by effect id when `merge` is set).
   */
  effects?: EffectInstance[] | undefined;
}

/** Create or update the preset (`preset.record` and `preset.recordFromOutput`). */
export function savePreset(
  s: ProgramSession,
  ctx: ServerContext,
  input: SavePresetInput,
): { preset: Preset; created: boolean } {
  const { category, scope } = requireCategoryFor(s, input.category, input.scope);
  assertPresetValuesValid(s, input);
  const incomingFixture = input.byFixture;
  const incomingProfile = input.byProfile;
  const existing =
    input.number === undefined
      ? undefined
      : s.program.presetByNumber(scope, input.category, input.number);

  const withEffects = (effects: EffectInstance[] | undefined): { effects?: EffectInstance[] } =>
    effects !== undefined && effects.length > 0 ? { effects } : {};

  let preset: Preset;
  if (existing) {
    const { effects: _drop, ...kept } = existing;
    const effects =
      input.effects === undefined
        ? existing.effects
        : input.merge
          ? mergeEffectsById(existing.effects ?? [], input.effects)
          : input.effects;
    preset = presetSchema.parse({
      ...kept,
      ...withEffects(effects),
      name: input.name ?? existing.name,
      values: input.merge
        ? {
            byFixture: mergeKeyedValues(existing.values.byFixture, incomingFixture),
            byProfile: mergeKeyedValues(existing.values.byProfile, incomingProfile),
          }
        : { byFixture: incomingFixture, byProfile: incomingProfile },
    });
  } else {
    const number =
      input.number ??
      lowestFreeNumber(s.program.presets({ scope, category: input.category }).map((p) => p.number));
    preset = presetSchema.parse({
      id: newId<PresetId>(),
      number,
      name: input.name ?? `${category.name} ${number}`,
      category: input.category,
      scope,
      values: { byFixture: incomingFixture, byProfile: incomingProfile },
      ...withEffects(input.effects),
    });
  }
  const stored = s.atomic(() => s.putPreset(preset, existing ?? null));
  ctx.recorder.summary = `Recorded ${presetLabel(stored, category.name)}`;
  return { preset: stored, created: !existing };
}

// ---- effect library -----------------------------------------------------------------------

function requireEffect(s: ProgramSession, id: string): EffectTemplate {
  const effect = s.program.effect(id);
  if (!effect) throw BeaconError.notFound('Effect not found', { effectId: id });
  return effect;
}

/** Targets of a template must exist: its group and fixtures. */
function assertEffectTargetsExist(s: ProgramSession, targets: EffectTemplate['targets']): void {
  if (targets.groupId !== undefined && !s.program.group(targets.groupId)) {
    throw BeaconError.notFound('Group not found', { groupId: targets.groupId });
  }
  if (targets.fixtureIds) assertFixturesExist(s, targets.fixtureIds);
}

const effectLabel = (e: Pick<EffectTemplate, 'name'>): string => `effect "${e.name}"`;

/** Bind the group, preset and effect library data commands. */
export function registerProgramHandlers(registry: CommandRegistry<ServerContext>): void {
  // ---- groups ------------------------------------------------------------------------------

  registry.register(groupCreate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const members = requestedMembers(input) ?? [];
    assertMembersValid(s, null, members);
    const number = input.number ?? lowestFreeNumber(s.program.groups().map((g) => g.number));
    assertGroupNumberFree(s, number);
    const group = groupSchema.parse({
      id: newId<GroupId>(),
      number,
      name: input.name ?? `Group ${number}`,
      ...(input.color ? { color: input.color } : {}),
      members,
    });
    s.atomic(() => s.venueWriter.put('groups', group, null));
    ctx.recorder.summary = `Created ${groupLabel(group)}`;
    return group;
  });

  registry.register(groupUpdate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireGroup(s, input.groupId);
    const members = requestedMembers(input);
    if (members) assertMembersValid(s, current.id, members);
    if (input.number !== undefined) assertGroupNumberFree(s, input.number, current.id);
    const draft: Record<string, unknown> = { ...current };
    if (input.name !== undefined) draft['name'] = input.name;
    if (input.number !== undefined) draft['number'] = input.number;
    if (members !== undefined) draft['members'] = members;
    if (input.color === null) delete draft['color'];
    else if (input.color !== undefined) draft['color'] = input.color;
    const next = groupSchema.parse(draft);
    s.atomic(() => s.venueWriter.put('groups', next, current));
    ctx.recorder.summary = `Updated ${groupLabel(next)}`;
    return next;
  });

  registry.register(groupDelete, (input, ctx) => {
    const s = openProgramSession(ctx);
    const group = requireGroup(s, input.groupId);
    // Groups that list it lose that member (they stay); all of it is one undo step.
    const parents = s.program
      .groups()
      .filter((g) => g.members.some((m) => 'groupId' in m && m.groupId === group.id));
    s.atomic(() => {
      s.venueWriter.putMany(
        'groups',
        parents.map((g) => ({
          after: {
            ...g,
            members: g.members.filter((m) => !('groupId' in m && m.groupId === group.id)),
          },
          before: g,
        })),
      );
      s.venueWriter.remove('groups', [{ id: group.id, before: group }]);
    });
    ctx.recorder.summary = `Deleted ${groupLabel(group)}`;
    return { groupId: group.id, deleted: true as const };
  });

  registry.register(groupDuplicate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const source = requireGroup(s, input.groupId);
    const number = lowestFreeNumber(s.program.groups().map((g) => g.number));
    // The copy is a new group: no plan icon, same members and color.
    const { planIcon: _icon, ...rest } = structuredClone(source);
    const copy = groupSchema.parse({
      ...rest,
      id: newId<GroupId>(),
      number,
      name: input.name ?? `${source.name} copy`.slice(0, 200),
    });
    s.atomic(() => s.venueWriter.put('groups', copy, null));
    ctx.recorder.summary = `Duplicated ${groupLabel(source)} as ${groupLabel(copy)}`;
    return copy;
  });

  registry.register(groupRecord, (input, ctx) => {
    const s = openProgramSession(ctx);
    assertFixturesExist(s, input.fixtureIds);
    const members = input.fixtureIds.map((fixtureId) => ({ fixtureId }));
    let existing: Group | undefined;
    if (input.groupId !== undefined) existing = requireGroup(s, input.groupId);
    else if (input.number !== undefined) existing = s.program.groupByNumber(input.number);

    if (existing) {
      const draft: Record<string, unknown> = { ...existing, members };
      if (input.name !== undefined) draft['name'] = input.name;
      if (input.color !== undefined) draft['color'] = input.color;
      const next = groupSchema.parse(draft);
      s.atomic(() => s.venueWriter.put('groups', next, existing));
      ctx.recorder.summary = `Recorded ${groupLabel(next)}`;
      return { group: next, created: false };
    }
    const number = input.number ?? lowestFreeNumber(s.program.groups().map((g) => g.number));
    const group = groupSchema.parse({
      id: newId<GroupId>(),
      number,
      name: input.name ?? `Group ${number}`,
      ...(input.color ? { color: input.color } : {}),
      members,
    });
    s.atomic(() => s.venueWriter.put('groups', group, null));
    ctx.recorder.summary = `Recorded ${groupLabel(group)}`;
    return { group, created: true };
  });

  // ---- group icons on the 2D plan ----------------------------------------------------------

  registry.register(groupIconPlace, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireGroup(s, input.groupId);
    const next = groupSchema.parse({ ...current, planIcon: { x: input.x, y: input.y } });
    s.atomic(() => s.venueWriter.put('groups', next, current));
    ctx.recorder.summary = `Showed ${groupLabel(next)} on the plan`;
    return next;
  });

  registry.register(groupIconMove, (input, ctx) => {
    const s = openProgramSession(ctx);
    const ids = input.moves.map((m) => m.groupId);
    if (new Set(ids).size !== ids.length) {
      throw BeaconError.validation('The same group is listed twice');
    }
    const changes = input.moves.map((move) => {
      const before = requireGroup(s, move.groupId);
      if (!before.planIcon) {
        throw BeaconError.notFound(`${groupLabel(before)} is not shown on the plan`, {
          groupId: before.id,
        });
      }
      return {
        before,
        after: groupSchema.parse({ ...before, planIcon: { x: move.x, y: move.y } }),
      };
    });
    s.atomic(() => s.venueWriter.putMany('groups', changes));
    ctx.recorder.summary = `Moved ${plural(ids.length, 'group icon')}`;
    ctx.recorder.coalesce = {
      key: `group.iconMove:${[...ids].sort().join(',')}`,
      windowMs: GROUP_ICON_MOVE_COALESCE_MS,
    };
    return { groupIds: ids };
  });

  registry.register(groupIconRemove, (input, ctx) => {
    const s = openProgramSession(ctx);
    const found = input.groupIds.map((id) => requireGroup(s, id));
    const shown = found.filter((g) => g.planIcon !== undefined);
    s.atomic(() =>
      s.venueWriter.putMany(
        'groups',
        shown.map((before) => {
          const { planIcon: _icon, ...rest } = before;
          return { before, after: groupSchema.parse(rest) };
        }),
      ),
    );
    ctx.recorder.summary = `Removed ${plural(shown.length, 'group icon')} from the plan`;
    return { groupIds: input.groupIds };
  });

  // ---- effect library ----------------------------------------------------------------------

  registry.register(effectCreate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const draft = input.effect;
    if (draft.id !== undefined && s.program.effect(draft.id)) {
      throw BeaconError.conflict('An effect with that id already exists', { effectId: draft.id });
    }
    assertEffectTargetsExist(s, draft.targets);
    const effect = effectTemplateSchema.parse({
      ...draft,
      id: draft.id ?? newId<EffectId>(),
      name: input.name ?? draft.name,
    });
    s.atomic(() => s.showWriter.put('effects', effect, null));
    ctx.recorder.summary = `Created ${effectLabel(effect)}`;
    return effect;
  });

  registry.register(effectUpdate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireEffect(s, input.effectId);
    if (input.patch.targets) assertEffectTargetsExist(s, input.patch.targets);
    const draft: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(input.patch)) {
      if (value === null) delete draft[key];
      else if (value !== undefined) draft[key] = value;
    }
    const next = effectTemplateSchema.parse(draft);
    s.atomic(() => s.showWriter.put('effects', next, current));
    ctx.recorder.summary = `Updated ${effectLabel(next)}`;
    return next;
  });

  registry.register(effectDelete, (input, ctx) => {
    const s = openProgramSession(ctx);
    const effect = requireEffect(s, input.effectId);
    s.atomic(() => s.showWriter.remove('effects', [{ id: effect.id, before: effect }]));
    ctx.recorder.summary = `Deleted ${effectLabel(effect)}`;
    return { effectId: effect.id, deleted: true as const };
  });

  // ---- presets -----------------------------------------------------------------------------

  registry.register(presetRecord, (input, ctx) => {
    const s = openProgramSession(ctx);
    return savePreset(s, ctx, {
      category: input.category,
      scope: input.scope,
      number: input.number,
      name: input.name,
      merge: input.merge,
      byFixture: input.values.byFixture ?? {},
      byProfile: input.values.byProfile ?? {},
    });
  });

  registry.register(presetUpdate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requirePreset(s, input.presetId);
    if (input.number !== undefined) {
      assertPresetNumberFree(s, current.scope, current.category, input.number, current.id);
    }
    const patch = input.values;
    if (patch) {
      assertPresetValuesValid(s, {
        byFixture: patch.byFixture?.set,
        byProfile: patch.byProfile?.set,
      });
    }
    const next = presetSchema.parse({
      ...current,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.number !== undefined ? { number: input.number } : {}),
      values: {
        byFixture: patch?.byFixture
          ? patchFixtureValues(current.values.byFixture, patch.byFixture)
          : current.values.byFixture,
        byProfile: patch?.byProfile
          ? patchProfileValues(current.values.byProfile, patch.byProfile)
          : current.values.byProfile,
      },
    });
    const stored = s.atomic(() => s.putPreset(next, current));
    ctx.recorder.summary = `Updated ${presetLabel(stored)}`;
    return stored;
  });

  registry.register(presetDelete, (input, ctx) => {
    const s = openProgramSession(ctx);
    const preset = requirePreset(s, input.presetId);
    const found = findPresetReferences(s.program.allCues(), preset.id);

    s.atomic(() => {
      if (input.mode === 'unlink' && found.cues.length > 0) {
        const fixtureIds = found.cues.flatMap((cue) => Object.keys(cue.values));
        const fixtures = s.rig.fixturesByIds([...new Set(fixtureIds)]);
        const source = {
          preset: (id: string) => s.program.preset(id),
          profileOf: (id: string) => fixtures.get(id)?.profileId,
        };
        s.showWriter.putMany(
          'cues',
          found.cues.map((cue) => {
            const values: Record<string, AttributeValues> = {};
            for (const [fixtureId, attrs] of Object.entries(cue.values)) {
              const own: AttributeValues = {};
              const given: AttributeValues = {};
              for (const [attribute, value] of Object.entries(attrs)) {
                if (value.kind === 'preset' && value.presetId === preset.id) {
                  Object.assign(given, presetRefValues(value, fixtureId, source));
                } else own[attribute] = value;
              }
              // Values the cue set itself won over the preset, and still do.
              const all = { ...given, ...own };
              if (Object.keys(all).length > 0) values[fixtureId] = all;
            }
            return { after: { ...cue, values }, before: cue };
          }),
        );
      }
      writerFor(s, preset.scope).remove('presets', [{ id: preset.id, before: preset }]);
    });
    ctx.recorder.summary =
      input.mode === 'unlink' && found.cues.length > 0
        ? `Deleted ${presetLabel(preset)} and unlinked ${plural(found.cues.length, 'cue')}`
        : `Deleted ${presetLabel(preset)}`;
    return {
      presetId: preset.id,
      deleted: true as const,
      mode: input.mode,
      references: found.counts,
    };
  });

  registry.register(presetDuplicate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const source = requirePreset(s, input.presetId);
    const number = lowestFreeNumber(
      s.program.presets({ scope: source.scope, category: source.category }).map((p) => p.number),
    );
    const copy = presetSchema.parse({
      ...structuredClone(source),
      // A copy has not been approved.
      approved: undefined,
      approvalLost: undefined,
      id: newId<PresetId>(),
      number,
      name: input.name ?? `${source.name} copy`.slice(0, 200),
    });
    s.atomic(() => writerFor(s, copy.scope).put('presets', copy, null));
    ctx.recorder.summary = `Duplicated ${presetLabel(source)} as ${presetLabel(copy)}`;
    return copy;
  });

  // ---- preset categories -------------------------------------------------------------------

  registry.register(presetCategoryCreate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const existing = s.program.presetCategories();
    const category = presetCategorySchema.parse({
      id: `C${randomBytes(6).toString('hex')}`,
      name: input.name,
      order: existing.reduce((max, c) => Math.max(max, c.order + 1), 0),
      families: sortFamilies(input.families),
    });
    s.atomic(() => s.showWriter.put('preset_categories', category, null));
    ctx.recorder.summary = `Added preset category "${category.name}"`;
    return category;
  });

  registry.register(presetCategoryUpdate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireCategory(s, input.categoryId);
    const next = presetCategorySchema.parse({
      ...current,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.families !== undefined ? { families: sortFamilies(input.families) } : {}),
    });
    s.atomic(() => s.showWriter.put('preset_categories', next, current));
    ctx.recorder.summary = `Updated preset category "${next.name}"`;
    return next;
  });

  registry.register(presetCategoryReorder, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = s.program.presetCategories();
    const ids = new Set(input.categoryIds);
    const same =
      ids.size === input.categoryIds.length &&
      ids.size === current.length &&
      current.every((c) => ids.has(c.id));
    if (!same) {
      throw BeaconError.validation('categoryIds must list every preset category once', [
        { path: ['categoryIds'], message: 'must be a permutation of the existing category ids' },
      ]);
    }
    const byId = new Map(current.map((c) => [c.id, c]));
    const reordered = input.categoryIds.map((id, order) => ({
      ...(byId.get(id) as PresetCategory),
      order,
    }));
    s.atomic(() =>
      s.showWriter.putMany(
        'preset_categories',
        reordered.map((after) => ({ after, before: byId.get(after.id) })),
      ),
    );
    ctx.recorder.summary = 'Reordered preset categories';
    return reordered;
  });

  registry.register(presetCategoryDelete, (input, ctx) => {
    const s = openProgramSession(ctx);
    const category = requireCategory(s, input.categoryId);
    const held = s.program.presets({ category: category.id });
    let movedTo: PresetCategory | undefined;
    if (held.length > 0) {
      if (input.moveTo === undefined) {
        throw BeaconError.conflict(
          `"${category.name}" holds ${plural(held.length, 'preset')}: choose a category to move them to`,
          { categoryId: category.id, presets: held.length },
        );
      }
      if (input.moveTo === category.id) {
        throw BeaconError.validation('Cannot move presets into the category being deleted', [
          { path: ['moveTo'], message: 'must be another category' },
        ]);
      }
      movedTo = requireCategory(s, input.moveTo);
      if (
        held.some((p) => p.scope === 'venue') &&
        !BUILTIN_PRESET_CATEGORY_IDS.includes(movedTo.id)
      ) {
        throw BeaconError.validation(`"${movedTo.name}" only holds show presets`, [
          { path: ['moveTo'], message: 'venue presets can only move to a built-in category' },
        ]);
      }
    }
    s.atomic(() => {
      if (movedTo) {
        for (const scope of ['venue', 'show'] as const) {
          const mine = held.filter((p) => p.scope === scope).sort((a, b) => a.number - b.number);
          if (mine.length === 0) continue;
          const taken = new Set(
            s.program.presets({ scope, category: movedTo.id }).map((p) => p.number),
          );
          const moved = mine.map((preset) => {
            const number = taken.has(preset.number) ? lowestFreeNumber([...taken]) : preset.number;
            taken.add(number);
            return {
              before: preset,
              after: { ...preset, number, category: movedTo.id },
            };
          });
          writerFor(s, scope).putMany('presets', moved);
        }
      }
      s.showWriter.remove('preset_categories', [{ id: category.id, before: category }]);
    });
    ctx.recorder.summary = movedTo
      ? `Deleted preset category "${category.name}" and moved ${plural(held.length, 'preset')} to "${movedTo.name}"`
      : `Deleted preset category "${category.name}"`;
    return {
      categoryId: category.id,
      deleted: true as const,
      moved: held.length,
      ...(movedTo ? { movedTo: movedTo.id } : {}),
    };
  });
}
