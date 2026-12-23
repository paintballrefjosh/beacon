import {
  BeaconError,
  cueRecordSchema,
  cuelistRecordSchema,
  hasPermission,
  lowestFreeNumber,
  newId,
  presetSchema,
  showImportParts,
} from '@beacon/core';
import type {
  AttributeValues,
  CommandRegistry,
  CueId,
  CueRecord,
  CuelistId,
  CuelistRecord,
  EffectTemplate,
  Group,
  GroupId,
  Preset,
  PresetCategory,
  PresetId,
  ShowParts,
  ShowPartsSource,
} from '@beacon/core';
import { matchFixtures, readPartsSource } from '../catalog/show-parts.js';
import type { PartsSource } from '../catalog/show-parts.js';
import { presetRefKey } from '../playback/values.js';
import type { ServerContext, Services } from '../services.js';
import { openProgramReader, openProgramSession, plural } from './program-support.js';
import { fixtureLabel } from './rig-support.js';

/** Read the show the parts come from. */
function openSource(services: Services, source: ShowPartsSource): PartsSource {
  if ('uploadId' in source) {
    const uploaded = services.uploads.showParts.get(source.uploadId);
    if (!uploaded) {
      throw BeaconError.notFound(
        'The uploaded show file was not found (uploads are kept for 30 minutes). Upload it again.',
        { uploadId: source.uploadId },
      );
    }
    return uploaded;
  }
  const { shows, venues } = services.catalog;
  if (source.showId === services.system.settings.currentShowId) {
    throw BeaconError.validation('Pick another show than the open one');
  }
  const show = shows.require(source.showId);
  const venue = venues.require(show.venueId);
  return readPartsSource({
    show: show.name,
    venue: { id: venue.id, name: venue.name },
    venueDb: venues.handle(venue.id),
    showDb: shows.handle(show.id),
  });
}

/** What a show holds, and how its lights match the open show's venue. */
export function listShowParts(services: Services, source: ShowPartsSource): ShowParts {
  const from = openSource(services, source);
  const { venueId, program, rig } = openProgramReader(services);
  const match = matchFixtures(from, { fixtures: rig.fixtures(), profiles: rig.profiles() });
  const groups = new Set<string>(program.groups().map((g) => g.id));
  const presets = new Set<string>(program.presets().map((p) => p.id));
  const cuelists = new Set<string>(program.cuelists().map((l) => l.id));
  const categories = new Map<string, string>(from.categories.map((c) => [c.id, c.name]));
  const cueCounts = new Map<string, number>();
  for (const { cuelistId } of from.cues) {
    cueCounts.set(cuelistId, (cueCounts.get(cuelistId) ?? 0) + 1);
  }
  return {
    source,
    show: from.show,
    venue: from.venue.name,
    sameVenue: from.venue.id === venueId,
    groups: from.groups.map(({ id, number, name }) => ({ id, number, name, here: groups.has(id) })),
    presets: from.presets.map(({ id, number, name, category }) => ({
      id,
      number,
      name,
      category: categories.get(category) ?? category,
      here: presets.has(id),
    })),
    cuelists: from.cuelists.map(({ id, number, name }) => ({
      id,
      number,
      name,
      here: cuelists.has(id),
      cueCount: cueCounts.get(id) ?? 0,
    })),
    fixtures: {
      total: from.fixtures.length,
      missing: [...match.missing.values()].map(fixtureLabel),
    },
  };
}

/** Bind `show.importParts`. */
export function registerPartsHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(showImportParts, (input, ctx) => {
    const s = openProgramSession(ctx);
    const from = openSource(ctx.services, input.source);
    const match = matchFixtures(from, { fixtures: s.rig.fixtures(), profiles: s.rig.profiles() });
    const skipped = new Map<string, string>();
    const fixtureHere = (id: string) => {
      const here = match.fixtures.get(id);
      const there = here === undefined ? match.missing.get(id) : undefined;
      if (there) skipped.set(id, fixtureLabel(there));
      return here;
    };

    const herePresets = s.program.presets();
    const hereGroups = s.program.groups();
    const hereCuelists = s.program.cuelists();
    const hereCategories = s.program.presetCategories();
    const mayAddCategories = hasPermission(ctx.actor, 'show.manage');

    // What is added. An item keeps its id when that is free, so the next import of something that
    // uses it finds it instead of adding it again.
    const groups: Group[] = [];
    const presets: Preset[] = [];
    const cuelists: CuelistRecord[] = [];
    const cues: CueRecord[] = [];
    const categories: PresetCategory[] = [];

    const numbers = {
      groups: new Set(hereGroups.map((g) => g.number)),
      cuelists: new Set(hereCuelists.map((l) => l.number)),
      presets: new Map<string, Set<number>>(),
    };
    const takeNumber = (used: Set<number>, wanted: number): number => {
      const number = used.has(wanted) ? lowestFreeNumber(used) : wanted;
      used.add(number);
      return number;
    };

    const known = {
      groups: new Set<string>(hereGroups.map((g) => g.id)),
      presets: new Set<string>(herePresets.map((p) => p.id)),
      cuelists: new Set<string>(hereCuelists.map((l) => l.id)),
    };
    const pickedGroups = new Set<string>(input.groupIds);
    const pickedPresets = new Set<string>(input.presetIds);
    const groupIds = new Map<string, GroupId>();
    const presetIds = new Map<string, PresetId>();
    let alongside = 0;

    /** The group here for one there; brought along when it is picked or not here yet. */
    const groupHere = (id: GroupId): GroupId | undefined => {
      const done = groupIds.get(id);
      if (done) return done;
      const picked = pickedGroups.has(id);
      if (known.groups.has(id) && !picked) return id;
      const there = from.groups.find((g) => g.id === id);
      if (!there) return undefined;
      const here = known.groups.has(id) ? newId<GroupId>() : id;
      groupIds.set(id, here);
      if (!picked) alongside++;
      const members: Group['members'] = there.members.flatMap((member): Group['members'] => {
        if ('fixtureId' in member) {
          const fixtureId = fixtureHere(member.fixtureId);
          return fixtureId ? [{ fixtureId }] : [];
        }
        const groupId = groupHere(member.groupId);
        return groupId ? [{ groupId }] : [];
      });
      groups.push({
        ...there,
        id: here,
        number: takeNumber(numbers.groups, there.number),
        members,
      });
      return here;
    };

    /** The category here for one there: the same one, one with the same name, or a new one. */
    const categoryIds = new Map<string, string>();
    const categoryHere = (id: string): string => {
      const done = categoryIds.get(id);
      if (done) return done;
      const all = [...hereCategories, ...categories];
      const there = from.categories.find((c) => c.id === id);
      const name = there?.name.trim().toLowerCase();
      let here = (
        all.find((c) => c.id === id) ?? all.find((c) => c.name.trim().toLowerCase() === name)
      )?.id;
      // Adding categories is an Admin's decision (`presetCategory.create`).
      if (here === undefined && !mayAddCategories) {
        here = all.find((c) => c.id === 'All')?.id ?? all[0]?.id;
      }
      if (here === undefined) {
        here = id;
        categories.push({
          id,
          name: there?.name ?? id,
          families: there?.families ?? ['Intensity', 'Color', 'Position', 'Beam', 'Other'],
          order: all.reduce((max, c) => Math.max(max, c.order + 1), 0),
        });
      }
      categoryIds.set(id, here);
      return here;
    };

    const effectHere = <T extends EffectTemplate>(effect: T): T => {
      const { groupId, fixtureIds } = effect.targets;
      const group = groupId && groupHere(groupId);
      const fixtures = fixtureIds?.flatMap((id) => fixtureHere(id) ?? []);
      // The preset a copied effect came from, when it is here too.
      const origin = effect.unlinkedFrom && presetIds.get(effect.unlinkedFrom);
      return {
        ...effect,
        unlinkedFrom: origin,
        targets: {
          ...(group ? { groupId: group } : {}),
          ...(fixtures ? { fixtureIds: fixtures } : {}),
        },
      };
    };
    const hasTargets = ({ targets }: EffectTemplate): boolean =>
      targets.groupId !== undefined || (targets.fixtureIds?.length ?? 0) > 0;

    const valuesHere = (values: AttributeValues): AttributeValues => {
      const out: Record<string, AttributeValues[string]> = {};
      for (const [key, value] of Object.entries(values)) {
        if (value.kind !== 'preset') {
          out[key] = value;
          continue;
        }
        const presetId = presetHere(value.presetId);
        if (!presetId) continue;
        // A reference is stored under the key of the preset's category, which may be another here.
        const there = from.presets.find((p) => p.id === value.presetId);
        const refKey = there && key === presetRefKey(there.category);
        out[refKey ? presetRefKey(categoryHere(there.category)) : key] = {
          ...value,
          presetId,
        };
      }
      return out;
    };
    const byFixtureHere = (values: Readonly<Record<string, AttributeValues>>) =>
      Object.fromEntries(
        Object.entries(values).flatMap(([id, attributes]) => {
          const here = fixtureHere(id);
          return here ? [[here, valuesHere(attributes)]] : [];
        }),
      );

    const presetHere = (id: PresetId): PresetId | undefined => {
      const done = presetIds.get(id);
      if (done) return done;
      const picked = pickedPresets.has(id);
      if (known.presets.has(id) && !picked) return id;
      const there = from.presets.find((p) => p.id === id);
      if (!there) return undefined;
      const here = known.presets.has(id) ? newId<PresetId>() : id;
      presetIds.set(id, here);
      if (!picked) alongside++;
      const category = categoryHere(there.category);
      let used = numbers.presets.get(category);
      if (!used) {
        used = new Set(
          herePresets
            .filter((p) => p.scope === 'show' && p.category === category)
            .map((p) => p.number),
        );
        numbers.presets.set(category, used);
      }
      const byProfile = Object.entries(there.values.byProfile).flatMap(([profileId, values]) => {
        const profile = match.profiles.get(profileId);
        return profile ? [[profile, valuesHere(values)]] : [];
      });
      presets.push(
        presetSchema.parse({
          ...there,
          id: here,
          scope: 'show',
          category,
          number: takeNumber(used, there.number),
          values: {
            byFixture: byFixtureHere(there.values.byFixture),
            byProfile: Object.fromEntries(byProfile) as Record<string, AttributeValues>,
          },
          ...(there.effects
            ? {
                // An effect that ran on certain lights would run on any selection without them.
                effects: there.effects.flatMap((effect) => {
                  const next = effectHere(effect);
                  return hasTargets(next) || !hasTargets(effect) ? [next] : [];
                }),
              }
            : {}),
        }),
      );
      return here;
    };

    const missing: string[] = [
      ...input.groupIds.filter((id) => !groupHere(id)),
      ...input.presetIds.filter((id) => !presetHere(id)),
    ];

    for (const id of new Set(input.cuelistIds)) {
      const there = from.cuelists.find((l) => l.id === id);
      if (!there) {
        missing.push(id);
        continue;
      }
      const cuelistId = known.cuelists.has(id) ? newId<CuelistId>() : id;
      // The Planning Center plan stays linked to the cuelist it was imported into.
      const { externalRef: _plan, ...rest } = there;
      cuelists.push(
        cuelistRecordSchema.parse({
          ...rest,
          id: cuelistId,
          number: takeNumber(numbers.cuelists, there.number),
          autoPlay: false,
        }),
      );
      const ours = from.cues.filter((cue) => cue.cuelistId === id);
      const cueIds = new Map<string, CueId>(
        ours.map((cue) => [cue.id, s.program.cue(cue.id) ? newId<CueId>() : cue.id]),
      );
      for (const cue of ours) {
        const { externalRef: _item, link, review, ...fields } = cue;
        const linked = link && cueIds.get(link.cueId);
        cues.push(
          cueRecordSchema.parse({
            ...fields,
            id: cueIds.get(cue.id),
            cuelistId,
            values: byFixtureHere(cue.values),
            effects: cue.effects.map(effectHere).filter(hasTargets),
            ...(link && linked ? { link: { ...link, cueId: linked } } : {}),
            // Still to be looked at; what it was before belongs to the other show.
            ...(review?.status === 'pending' ? { review: { ...review, previous: null } } : {}),
          }),
        );
      }
    }
    if (missing.length > 0) {
      throw BeaconError.notFound('The other show does not have everything that was picked', {
        ids: missing,
      });
    }

    const fresh = <T extends { id: string }>(items: readonly T[]) =>
      items.map((after) => ({ after, before: null }));
    s.atomic(() => {
      s.showWriter.putMany('preset_categories', fresh(categories));
      s.venueWriter.putMany('groups', fresh(groups));
      for (const preset of presets) s.putPreset(preset, null);
      s.showWriter.putMany('cuelists', fresh(cuelists));
      for (const cue of cues) s.putCue(cue, null);
    });

    const added = [
      groups.length > 0 ? plural(groups.length, 'group') : '',
      presets.length > 0 ? plural(presets.length, 'preset') : '',
      cuelists.length > 0 ? plural(cuelists.length, 'cuelist') : '',
    ].filter(Boolean);
    ctx.recorder.summary = `Imported ${added.join(', ')} from "${from.show}"`;
    return {
      groups: groups.map((g) => g.id),
      presets: presets.map((p) => p.id),
      cuelists: cuelists.map((l) => l.id),
      cues: cues.length,
      alongside,
      skippedFixtures: [...skipped.values()],
    };
  });
}
