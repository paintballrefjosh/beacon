import {
  BeaconError,
  fixtureAdd,
  fixtureDelete,
  fixtureMove,
  fixturePatch,
  fixtureProfileSchema,
  fixtureRenumber,
  fixtureSchema,
  fixtureUnpatch,
  fixtureUpdate,
  newId,
  packSequential,
  profileAdd,
  profileDelete,
  profileUpdate,
} from '@beacon/core';
import type {
  CommandRegistry,
  Fixture,
  FixtureId,
  FixtureProfile,
  PatchSpan,
  Vec3,
} from '@beacon/core';
import { findMode } from '../catalog/rig.js';
import { ProfileResources } from '../catalog/scene.js';
import type { ServerContext } from '../services.js';
import { deepEqual, toJsonDoc } from '../undo/doc-json.js';
import {
  assertUniqueNumbers,
  checkPatch,
  fixtureLabel,
  footprintOf,
  listSome,
  openRigSession,
  outputUniverses,
  profileMap,
  spansOf,
} from './rig-support.js';
import type { RigSession } from './rig-support.js';
import { openProgramSession, removeFixturesFromProgramming } from './program-support.js';
import { findOverlaps } from '@beacon/core';

/** How long consecutive `fixture.move` calls on the same fixtures merge into one undo step. */
export const MOVE_COALESCE_MS = 1000;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

function requireFixtures(session: RigSession, ids: readonly string[]): Map<string, Fixture> {
  const unique = new Set(ids);
  if (unique.size !== ids.length) throw BeaconError.validation('The same fixture is listed twice');
  const found = session.rig.fixturesByIds(ids);
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw BeaconError.notFound(
      `Unknown fixture${missing.length === 1 ? '' : 's'}: ${listSome(missing)}`,
      {
        ids: missing,
      },
    );
  }
  return found;
}

function requireProfile(session: RigSession, profileId: string): FixtureProfile {
  const profile = session.rig.profile(profileId);
  if (!profile) {
    throw BeaconError.notFound('Profile not found in this venue. Add it with profile.add first.', {
      profileId,
    });
  }
  return profile;
}

/** The fixtures with `replacements` swapped in, for validating the final state. */
function withReplaced(
  all: readonly Fixture[],
  replacements: ReadonlyMap<string, Fixture>,
): Fixture[] {
  const seen = new Set<string>();
  const result = all.map((f) => {
    const replacement = replacements.get(f.id);
    if (replacement) seen.add(f.id);
    return replacement ?? f;
  });
  for (const [id, fixture] of replacements) if (!seen.has(id)) result.push(fixture);
  return result;
}

function parseFixture(doc: unknown): Fixture {
  return fixtureSchema.parse(doc);
}

function mergeVec(base: Vec3, patch: Partial<Vec3> | undefined): Vec3 {
  if (!patch) return base;
  return { x: patch.x ?? base.x, y: patch.y ?? base.y, z: patch.z ?? base.z };
}

function duplicateModeIds(profile: FixtureProfile): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const mode of profile.modes) {
    if (seen.has(mode.id)) dupes.add(mode.id);
    seen.add(mode.id);
  }
  return [...dupes];
}

/** Bind the profile and fixture commands (SPEC §9.3 "Patch"). */
export function registerRigHandlers(registry: CommandRegistry<ServerContext>): void {
  // ---- profiles ----------------------------------------------------------------------------

  registry.register(profileAdd, (input, ctx) => {
    const s = openRigSession(ctx);
    const sameId = s.rig.profile(input.id);
    if (sameId) {
      if (deepEqual(toJsonDoc(sameId), toJsonDoc(input)))
        return { profile: sameId, created: false };
      throw BeaconError.conflict(
        'A different profile with this id already exists in the venue. Use profile.update to change it.',
        { profileId: input.id },
      );
    }
    if (input.sourceRef !== undefined) {
      const same = s.rig
        .profiles()
        .find(
          (p) =>
            p.source === input.source &&
            p.sourceRef === input.sourceRef &&
            p.revision === input.revision,
        );
      if (same) return { profile: same, created: false };
    }
    const dupes = duplicateModeIds(input);
    if (dupes.length > 0) {
      throw BeaconError.validation('Mode ids must be unique within a profile', [
        { path: ['modes'], message: `duplicate mode id ${dupes.join(', ')}` },
      ]);
    }
    // Pictures (gobo images) that came with the GDTF this profile was previewed from.
    const pictures = ctx.services.uploads.profileResources.get(input.id);
    s.db.transaction(() => {
      s.writer.put('profiles', input, null);
      if (pictures) {
        const resources = new ProfileResources(s.db);
        for (const file of pictures) {
          resources.put(input.id, {
            name: file.name,
            mime: file.mime,
            bytes: Buffer.from(file.bytes),
          });
        }
      }
    })();
    if (pictures) ctx.services.uploads.profileResources.delete(input.id);
    ctx.recorder.summary = `Added profile ${input.manufacturer} ${input.model}`;
    return { profile: input, created: true };
  });

  registry.register(profileUpdate, (input, ctx) => {
    const s = openRigSession(ctx);
    const current = requireProfile(s, input.profileId);
    const draft: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(input.changes)) {
      if (value === undefined) continue;
      if (value === null) delete draft[key];
      else draft[key] = value;
    }
    const parsed = fixtureProfileSchema.safeParse(draft);
    if (!parsed.success) {
      throw BeaconError.validation(
        'The changes would make the profile invalid',
        parsed.error.issues.map((i) => ({
          path: i.path.filter((p): p is string | number => typeof p !== 'symbol'),
          message: i.message,
        })),
      );
    }
    const next = parsed.data;
    const dupes = duplicateModeIds(next);
    if (dupes.length > 0) {
      throw BeaconError.validation('Mode ids must be unique within a profile', [
        { path: ['modes'], message: `duplicate mode id ${dupes.join(', ')}` },
      ]);
    }
    if (deepEqual(toJsonDoc(current), toJsonDoc(next))) return { profile: current, warnings: [] };

    const users = s.rig.fixturesUsingProfile(current.id);
    const removed = users.filter((f) => !findMode(next, f.modeId));
    if (removed.length > 0) {
      throw BeaconError.conflict(
        `A mode that is still used by fixtures cannot be removed: ${listSome(removed.map(fixtureLabel))}`,
        { fixtures: removed.map((f) => ({ id: f.id, number: f.number, name: f.name })) },
      );
    }
    // A footprint change moves the end of every fixture that uses the mode.
    const resized = users.filter(
      (f) =>
        f.patch && footprintOf(f, profileMap([current])) !== footprintOf(f, profileMap([next])),
    );
    const warnings: string[] = [];
    if (resized.length > 0) {
      const all = s.rig.fixtures();
      const profiles = profileMap(s.rig.profiles().map((p) => (p.id === next.id ? next : p)));
      const changed = new Set(resized.map((f) => f.id));
      // Overflow is fatal; overlaps this change creates are reported, not blocked.
      const before = new Set(
        findOverlaps(spansOf(all, profileMap(s.rig.profiles())), changed).map(
          (o) => `${o.a}|${o.b}`,
        ),
      );
      const afterSpans: PatchSpan[] = spansOf(all, profiles);
      checkPatch({
        final: all,
        profiles,
        changed,
        allowOverlap: true,
        outputUniverses: new Set(afterSpans.map((x) => x.universe)),
      });
      const byId = new Map<string, Fixture>(all.map((f) => [f.id, f]));
      for (const o of findOverlaps(afterSpans, changed)) {
        if (before.has(`${o.a}|${o.b}`)) continue;
        const a = byId.get(o.a);
        const b = byId.get(o.b);
        warnings.push(
          `Resizing the mode makes fixture ${a ? fixtureLabel(a) : o.a} overlap fixture ${b ? fixtureLabel(b) : o.b} in universe ${o.universe}`,
        );
      }
    }
    s.db.transaction(() => s.writer.put('profiles', next, current))();
    ctx.recorder.summary = `Updated profile ${next.manufacturer} ${next.model}`;
    return { profile: next, warnings };
  });

  registry.register(profileDelete, (input, ctx) => {
    const s = openRigSession(ctx);
    const profile = requireProfile(s, input.profileId);
    const users = s.rig.fixturesUsingProfile(profile.id);
    if (users.length > 0) {
      throw BeaconError.conflict(
        `Profile ${profile.manufacturer} ${profile.model} is used by ${plural(users.length, 'fixture')}: ${listSome(users.map(fixtureLabel))}`,
        { fixtures: users.map((f) => ({ id: f.id, number: f.number, name: f.name })) },
      );
    }
    s.db.transaction(() => s.writer.remove('profiles', [{ id: profile.id, before: profile }]))();
    ctx.recorder.summary = `Deleted profile ${profile.manufacturer} ${profile.model}`;
    return { profileId: profile.id, deleted: true as const };
  });

  // ---- fixtures ----------------------------------------------------------------------------

  registry.register(fixtureAdd, (input, ctx) => {
    const s = openRigSession(ctx);
    const profile = requireProfile(s, input.profileId);
    const mode = findMode(profile, input.modeId);
    if (!mode) {
      throw BeaconError.notFound(`Profile ${profile.shortName} has no mode with that id`, {
        modeId: input.modeId,
      });
    }
    const existing = s.rig.fixtures();
    const start = input.startNumber ?? s.rig.maxFixtureNumber() + 1;
    let template = input.name ?? `${profile.shortName} {n}`;
    if (input.count > 1 && !/\{[ni]\}/.test(template)) template += ' {n}';

    const warnings: string[] = [];
    let placements: ({ universe: number; address: number } | null)[] = Array.from(
      { length: input.count },
      () => null,
    );
    if (input.universe !== undefined && input.startAddress !== undefined) {
      const packed = packSequential(
        Array.from({ length: input.count }, () => mode.footprint),
        { universe: input.universe, address: input.startAddress },
        { gap: input.addressGap, wrapUniverses: input.wrapUniverses },
      );
      if (!packed.ok) throw BeaconError.conflict(`Cannot patch: ${packed.reason}`);
      placements = packed.placements;
      const wraps = packed.placements.flatMap((p, i) => (p.wrapped ? [i] : []));
      for (const i of wraps) {
        warnings.push(
          `Fixture ${start + i * input.numberStep} continues in universe ${packed.placements[i]?.universe} because the universe before it is full`,
        );
      }
    }

    const created: Fixture[] = Array.from({ length: input.count }, (_, i) => {
      const number = start + i * input.numberStep;
      const placement = placements[i];
      const position = input.position
        ? {
            x: input.position.x + (input.spacing?.x ?? 0) * i,
            y: input.position.y + (input.spacing?.y ?? 0) * i,
            z: input.position.z + (input.spacing?.z ?? 0) * i,
          }
        : undefined;
      return parseFixture({
        id: newId<FixtureId>(),
        number,
        name: template.replaceAll('{n}', String(number)).replaceAll('{i}', String(i + 1)),
        profileId: profile.id,
        modeId: mode.id,
        patch: placement ? { universe: placement.universe, address: placement.address } : null,
        ...(position ? { position } : {}),
        ...(input.rotation ? { rotation: input.rotation } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      });
    });

    const final = [...existing, ...created];
    const changed = new Set(created.map((f) => f.id));
    assertUniqueNumbers(final, changed);
    warnings.push(
      ...checkPatch({
        final,
        profiles: profileMap(s.rig.profiles()),
        changed,
        allowOverlap: input.allowOverlap,
        outputUniverses: outputUniverses(ctx.services),
      }),
    );
    s.db.transaction(() =>
      s.writer.putMany(
        'fixtures',
        created.map((after) => ({ after, before: null })),
      ),
    )();
    ctx.recorder.summary = `Added ${plural(created.length, 'fixture')}`;
    return { fixtures: created, warnings };
  });

  registry.register(fixtureUpdate, (input, ctx) => {
    const s = openRigSession(ctx);
    const found = requireFixtures(
      s,
      input.updates.map((u) => u.id),
    );
    const profiles = profileMap(s.rig.profiles());
    const next = new Map<string, Fixture>();
    const resized = new Set<string>();
    for (const update of input.updates) {
      const { id, notes, tags, modeId, patch, ...simple } = update;
      const current = found.get(id) as Fixture;
      const draft: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(simple))
        if (value !== undefined) draft[key] = value;
      if (modeId !== undefined && modeId !== current.modeId) {
        const profile = profiles.get(current.profileId);
        if (!profile || !findMode(profile, modeId)) {
          throw BeaconError.notFound(
            `Fixture ${fixtureLabel(current)}: its profile has no such mode`,
            {
              id,
              modeId,
            },
          );
        }
        draft['modeId'] = modeId;
        resized.add(id);
      }
      if (patch !== undefined) {
        const same =
          patch === null
            ? current.patch === null
            : current.patch?.universe === patch.universe && current.patch.address === patch.address;
        if (!same) {
          draft['patch'] = patch;
          resized.add(id);
        }
      }
      if (notes !== undefined) {
        if (notes === null || notes === '') delete draft['notes'];
        else draft['notes'] = notes;
      }
      if (tags !== undefined) {
        if (tags === null || tags.length === 0) delete draft['tags'];
        else draft['tags'] = tags;
      }
      next.set(id, parseFixture(draft));
    }

    const final = withReplaced(s.rig.fixtures(), next);
    const numberChanged = new Set(
      [...next.values()].filter((f) => f.number !== found.get(f.id)?.number).map((f) => f.id),
    );
    assertUniqueNumbers(final, numberChanged);
    const warnings = checkPatch({
      final,
      profiles,
      changed: resized,
      allowOverlap: input.allowOverlap,
      outputUniverses: outputUniverses(ctx.services),
    });
    s.db.transaction(() =>
      s.writer.putMany(
        'fixtures',
        [...next.values()].map((after) => ({ after, before: found.get(after.id) })),
      ),
    )();
    ctx.recorder.summary = `Updated ${plural(input.updates.length, 'fixture')}`;
    return { fixtures: input.updates.map((u) => next.get(u.id) as Fixture), warnings };
  });

  registry.register(fixturePatch, (input, ctx) => {
    const s = openRigSession(ctx);
    const warnings: string[] = [];
    const targets = new Map<string, { universe: number; address: number }>();
    if (input.assignments) {
      for (const a of input.assignments) {
        if (targets.has(a.id)) throw BeaconError.validation('The same fixture is listed twice');
        targets.set(a.id, { universe: a.universe, address: a.address });
      }
    }
    const ids = input.assignments
      ? input.assignments.map((a) => a.id)
      : (input.sequential?.ids ?? []);
    const found = requireFixtures(s, ids);
    const profiles = profileMap(s.rig.profiles());
    if (input.sequential) {
      const seq = input.sequential;
      const footprints = seq.ids.map((id) => {
        const fixture = found.get(id) as Fixture;
        const footprint = footprintOf(fixture, profiles);
        if (footprint === undefined) {
          throw BeaconError.conflict(`Fixture ${fixtureLabel(fixture)} has no known profile mode`);
        }
        return footprint;
      });
      const packed = packSequential(
        footprints,
        { universe: seq.universe, address: seq.address },
        { gap: seq.gap, wrapUniverses: seq.wrapUniverses },
      );
      if (!packed.ok) throw BeaconError.conflict(`Cannot patch: ${packed.reason}`);
      seq.ids.forEach((id, i) => {
        const placement = packed.placements[i];
        if (!placement) return;
        targets.set(id, { universe: placement.universe, address: placement.address });
        if (placement.wrapped) {
          warnings.push(
            `Fixture ${fixtureLabel(found.get(id) as Fixture)} continues in universe ${placement.universe} because the universe before it is full`,
          );
        }
      });
    }
    const next = new Map<string, Fixture>();
    for (const [id, patch] of targets) next.set(id, { ...(found.get(id) as Fixture), patch });
    warnings.push(
      ...checkPatch({
        final: withReplaced(s.rig.fixtures(), next),
        profiles,
        changed: new Set(next.keys()),
        allowOverlap: input.allowOverlap,
        outputUniverses: outputUniverses(ctx.services),
      }),
    );
    s.db.transaction(() =>
      s.writer.putMany(
        'fixtures',
        [...next.values()].map((after) => ({ after, before: found.get(after.id) })),
      ),
    )();
    ctx.recorder.summary = `Patched ${plural(next.size, 'fixture')}`;
    return { fixtures: ids.map((id) => next.get(id) as Fixture), warnings };
  });

  registry.register(fixtureUnpatch, (input, ctx) => {
    const s = openRigSession(ctx);
    const found = requireFixtures(s, input.ids);
    const next = new Map<string, Fixture>(
      input.ids.map((id) => [id, { ...(found.get(id) as Fixture), patch: null }]),
    );
    s.db.transaction(() =>
      s.writer.putMany(
        'fixtures',
        [...next.values()].map((after) => ({ after, before: found.get(after.id) })),
      ),
    )();
    ctx.recorder.summary = `Unpatched ${plural(next.size, 'fixture')}`;
    return { fixtures: input.ids.map((id) => next.get(id) as Fixture), warnings: [] };
  });

  registry.register(fixtureMove, (input, ctx) => {
    const s = openRigSession(ctx);
    const ids = input.moves.map((m) => m.id);
    const found = requireFixtures(s, ids);
    const next = input.moves.map((move) => {
      const current = found.get(move.id) as Fixture;
      return {
        ...current,
        position: mergeVec(current.position, move.position),
        rotation: mergeVec(current.rotation, move.rotation),
      };
    });
    s.db.transaction(() =>
      s.writer.putMany(
        'fixtures',
        next.map((after) => ({ after, before: found.get(after.id) })),
      ),
    )();
    ctx.recorder.summary = `Moved ${plural(ids.length, 'fixture')}`;
    ctx.recorder.coalesce = {
      key: `fixture.move:${[...ids].sort().join(',')}`,
      windowMs: MOVE_COALESCE_MS,
    };
    return { ids };
  });

  registry.register(fixtureDelete, (input, ctx) => {
    const s = openRigSession(ctx);
    const found = requireFixtures(s, input.ids);
    // The fixtures leave groups, presets and cues in the same undoable step.
    const p = openProgramSession(ctx);
    const cleaned = p.atomic(() => {
      s.writer.remove(
        'fixtures',
        input.ids.map((id) => ({ id, before: found.get(id) })),
      );
      return removeFixturesFromProgramming(p, new Set(input.ids));
    });
    const touched = [
      cleaned.groups > 0 ? plural(cleaned.groups, 'group') : '',
      cleaned.presets > 0 ? plural(cleaned.presets, 'preset') : '',
      cleaned.cues > 0 ? plural(cleaned.cues, 'cue') : '',
    ].filter(Boolean);
    ctx.recorder.summary = `Deleted ${plural(input.ids.length, 'fixture')}${
      touched.length > 0 ? ` (removed from ${touched.join(', ')})` : ''
    }`;
    return { ids: input.ids };
  });

  registry.register(fixtureRenumber, (input, ctx) => {
    const s = openRigSession(ctx);
    const found = requireFixtures(s, input.ids);
    const next = new Map<string, Fixture>(
      input.ids.map((id, i) => [
        id,
        { ...(found.get(id) as Fixture), number: input.start + i * input.step },
      ]),
    );
    assertUniqueNumbers(withReplaced(s.rig.fixtures(), next), new Set(next.keys()));
    s.db.transaction(() =>
      s.writer.putMany(
        'fixtures',
        [...next.values()].map((after) => ({
          after: parseFixture(after),
          before: found.get(after.id),
        })),
      ),
    )();
    ctx.recorder.summary = `Renumbered ${plural(next.size, 'fixture')}`;
    return { fixtures: input.ids.map((id) => next.get(id) as Fixture) };
  });
}
