import { fixtureSchema, matrixToPose, newId } from '@beacon/core';
import type {
  Fixture,
  FixtureId,
  FixtureProfile,
  MvrFixturePreview,
  MvrGeometryPreview,
  MvrImportOptions,
  MvrPreview,
  Patch,
} from '@beacon/core';
import { extOf } from './prepare.js';
import type { PlannedProfile, PreparedMvr } from './prepare.js';

/** The tag that links a fixture to its MVR `uuid` (re-imports update it in place). */
export const MVR_TAG_PREFIX = 'mvr:';

const MAX_WARNINGS = 200;

export interface PlanMvrArgs {
  /** The unpacked file (`prepareMvr`, which runs in the import worker). */
  doc: PreparedMvr;
  options: MvrImportOptions;
  /** The profiles and fixtures of the venue as they are now. */
  profiles: readonly FixtureProfile[];
  fixtures: readonly Fixture[];
}

export interface MvrPlan {
  preview: MvrPreview;
  newProfiles: PlannedProfile[];
  /** Fixtures to write; `before` is the fixture being updated (`null` for a new one). */
  writes: { after: Fixture; before: Fixture | null }[];
  /** The merged room model, when requested and available. */
  room?: { name: string; glb: Uint8Array };
}

const lower = (s: string): string => s.trim().toLowerCase();

/** `Manufacturer@Fixture Type@Revision` (GDTF Share file names) without the extension. */
function parseSpecName(
  spec: string,
): { manufacturer: string; model: string; revision?: string } | null {
  const base =
    spec
      .replace(/\.gdtf$/i, '')
      .split(/[\\/]/)
      .pop() ?? '';
  const parts = base.split('@');
  if (parts.length < 2 || !parts[0] || !parts[1]) return null;
  return { manufacturer: parts[0], model: parts[1], ...(parts[2] ? { revision: parts[2] } : {}) };
}

function findExisting(
  candidate: Pick<
    FixtureProfile,
    'id' | 'manufacturer' | 'model' | 'revision' | 'source' | 'sourceRef'
  >,
  existing: readonly FixtureProfile[],
): FixtureProfile | undefined {
  return (
    existing.find((p) => p.id === candidate.id) ??
    (candidate.sourceRef !== undefined
      ? existing.find(
          (p) =>
            p.source === candidate.source &&
            p.sourceRef === candidate.sourceRef &&
            p.revision === candidate.revision,
        )
      : undefined) ??
    existing.find(
      (p) =>
        lower(p.manufacturer) === lower(candidate.manufacturer) &&
        lower(p.model) === lower(candidate.model) &&
        lower(p.revision) === lower(candidate.revision),
    )
  );
}

interface ResolvedProfile {
  status: 'matched' | 'imported' | 'missing';
  profile?: FixtureProfile;
  planned?: PlannedProfile;
  reason?: string;
}

/**
 * Work out what importing an MVR file into a venue would do, without touching anything: which
 * profiles resolve how, what each fixture becomes (number, patch, position, conflicts) and what
 * the room model would be. {@link MvrPlan.writes} and the rest are what the command applies.
 */
export function planMvr(args: PlanMvrArgs): MvrPlan {
  const { doc, options } = args;
  const warnings: string[] = [...doc.warnings];
  const warn = (message: string): void => {
    if (warnings.length === MAX_WARNINGS) warnings.push('More warnings were left out');
    else if (warnings.length < MAX_WARNINGS) warnings.push(message);
  };

  // ---- profiles --------------------------------------------------------------------------
  const resolvedBySpec = new Map<string, ResolvedProfile>();
  const plannedByFile = new Map<string, ResolvedProfile>();
  const newProfiles: PlannedProfile[] = [];

  const resolveProfile = (spec: string | undefined): ResolvedProfile => {
    if (!spec) return { status: 'missing', reason: 'the fixture names no GDTF' };
    const cached = resolvedBySpec.get(spec);
    if (cached) return cached;
    const result = resolveUncached(spec);
    resolvedBySpec.set(spec, result);
    return result;
  };

  const resolveUncached = (spec: string): ResolvedProfile => {
    const file = doc.resolved.get(spec);
    if (file) {
      const known = plannedByFile.get(file);
      if (known) return known;
      const gdtf = doc.gdtfs.get(file);
      let resolved: ResolvedProfile;
      if (!gdtf?.planned) {
        resolved = { status: 'missing', reason: gdtf?.reason ?? `${file} cannot be read` };
      } else {
        const { planned } = gdtf;
        const existing = findExisting(planned.profile, args.profiles);
        const inPlan = findExisting(
          planned.profile,
          newProfiles.map((p) => p.profile),
        );
        if (existing) {
          resolved = { status: 'matched', profile: existing };
        } else if (inPlan) {
          resolved = { status: 'imported', profile: inPlan };
        } else {
          for (const w of gdtf.warnings) warn(`${file}: ${w}`);
          newProfiles.push(planned);
          resolved = { status: 'imported', profile: planned.profile, planned };
        }
      }
      plannedByFile.set(file, resolved);
      return resolved;
    }
    // Not in the archive: a profile of the venue with the same name will do.
    const named = parseSpecName(spec);
    if (named) {
      const candidates = args.profiles.filter(
        (p) =>
          lower(p.manufacturer) === lower(named.manufacturer) &&
          lower(p.model) === lower(named.model),
      );
      const match =
        candidates.find((p) => named.revision && lower(p.revision) === lower(named.revision)) ??
        candidates[0];
      if (match) return { status: 'matched', profile: match };
    }
    return { status: 'missing', reason: `"${spec}" is not in the file and not in the venue` };
  };

  // ---- fixtures --------------------------------------------------------------------------
  const existingByTag = new Map<string, Fixture>();
  for (const f of args.fixtures) {
    for (const tag of f.tags ?? []) {
      if (tag.startsWith(MVR_TAG_PREFIX)) existingByTag.set(tag.slice(MVR_TAG_PREFIX.length), f);
    }
  }
  const profileById = new Map(args.profiles.map((p) => [p.id, p]));
  const footprintOf = (f: Fixture): number | undefined =>
    profileById.get(f.profileId)?.modes.find((m) => m.id === f.modeId)?.footprint;

  // Which existing fixtures this import replaces (their numbers and patch are up for grabs).
  const replacing = new Set<string>();
  if (options.fixtures === 'replace') {
    for (const entry of doc.fixtures) {
      const hit = existingByTag.get(entry.uuid);
      if (hit && entry.uuid) replacing.add(hit.id);
    }
  }

  interface Span {
    universe: number;
    address: number;
    end: number;
    label: string;
  }
  const spans = new Map<number, Span[]>();
  const addSpan = (patch: Patch, footprint: number, label: string): void => {
    const list = spans.get(patch.universe) ?? [];
    list.push({
      universe: patch.universe,
      address: patch.address,
      end: patch.address + footprint - 1,
      label,
    });
    spans.set(patch.universe, list);
  };
  const taken = new Set<number>();
  for (const f of args.fixtures) {
    taken.add(f.number);
    if (replacing.has(f.id)) continue;
    const fp = footprintOf(f);
    if (f.patch && fp !== undefined) addSpan(f.patch, fp, `${f.number} "${f.name}"`);
  }
  let maxNumber = Math.max(0, ...args.fixtures.map((f) => f.number));
  let sequence = options.numbering?.start;

  const nextFree = (from: number): number => {
    let n = from;
    while (taken.has(n)) n++;
    return n;
  };

  const previews: MvrFixturePreview[] = [];
  const writes: MvrPlan['writes'] = [];
  const skippedProfiles = new Set<string>();
  let conflicts = 0;

  for (const entry of doc.fixtures) {
    const label = entry.name || entry.uuid || 'unnamed fixture';
    const resolved = resolveProfile(entry.gdtfSpec);
    const profile = resolved.profile;
    const existing = entry.uuid ? existingByTag.get(entry.uuid) : undefined;

    // Mode.
    let mode = profile?.modes.find((m) => lower(m.name) === lower(entry.gdtfMode ?? ''));
    let modeFound = mode !== undefined;
    if (profile && !mode && !entry.gdtfMode) {
      mode = profile.modes[0];
      modeFound = mode !== undefined;
      if (profile.modes.length > 1) warn(`${label}: no GDTFMode given, using "${mode?.name}"`);
    }

    const pose = matrixToPose(entry.matrix, 'mm');
    const zero = { x: 0, y: 0, z: 0 };
    const base: Omit<MvrFixturePreview, 'number' | 'action' | 'patch' | 'position' | 'rotation'> = {
      uuid: entry.uuid,
      name: label,
      ...(entry.layer ? { layer: entry.layer } : {}),
      profile: {
        status: resolved.status,
        ...(profile
          ? { profileId: profile.id, name: `${profile.manufacturer} ${profile.model}` }
          : {}),
        ...(entry.gdtfSpec ? { gdtfSpec: entry.gdtfSpec } : {}),
      },
      mode: { ...(entry.gdtfMode ? { name: entry.gdtfMode } : {}), found: modeFound },
    };
    const skip = (reason: string, number = entry.number ?? 0): void => {
      previews.push({
        ...base,
        number: Math.max(1, number),
        action: 'skip',
        skipReason: reason,
        patch: null,
        position: options.positions ? pose.position : zero,
        rotation: options.positions ? pose.rotation : zero,
      });
    };

    if (options.fixtures === 'skip') {
      skip('fixtures are not imported');
      continue;
    }
    if (existing && options.fixtures === 'add') {
      skip('already imported from this file (use replace to update it)', existing.number);
      continue;
    }
    if (!profile || resolved.status === 'missing') {
      const reason = `no fixture profile: ${resolved.reason ?? 'unknown'}`;
      skip(reason);
      if (entry.gdtfSpec) skippedProfiles.add(entry.gdtfSpec);
      continue;
    }
    if (!mode) {
      skip(`mode "${entry.gdtfMode}" not found in ${profile.manufacturer} ${profile.model}`);
      continue;
    }

    // Number.
    let number: number;
    if (existing) {
      number = existing.number;
      taken.add(number);
    } else if (sequence !== undefined) {
      number = nextFree(sequence);
      if (number !== sequence) warn(`${label}: number ${sequence} is in use, numbered ${number}`);
      sequence = number + 1;
    } else if (entry.number !== undefined && !taken.has(entry.number)) {
      number = entry.number;
    } else {
      number = nextFree(maxNumber + 1);
      if (entry.number !== undefined) {
        warn(`${label}: FixtureID ${entry.number} is already in use, numbered ${number}`);
      }
    }
    taken.add(number);
    maxNumber = Math.max(maxNumber, number);

    // Patch.
    let patch: Patch | null = existing && !options.patch ? existing.patch : null;
    let conflict: string | undefined;
    if (options.patch && entry.addresses.length > 0) {
      const sorted = [...entry.addresses].sort((a, b) => a.break - b.break);
      const first = sorted[0];
      if (sorted.length > 1) {
        warn(`${label}: addressed on ${sorted.length} DMX breaks, only the first is patched`);
      }
      if (first) {
        const end = first.address + mode.footprint - 1;
        if (first.universe > 63999) {
          conflict = `universe ${first.universe} is out of range`;
        } else if (end > 512) {
          conflict = `${mode.footprint} channels at ${first.address} would end at address ${end}, past 512`;
        } else {
          const clash = (spans.get(first.universe) ?? []).find(
            (s) => s.address <= end && first.address <= s.end,
          );
          if (clash) {
            conflict = `overlaps fixture ${clash.label} in universe ${first.universe} at address ${Math.max(clash.address, first.address)}-${Math.min(clash.end, end)}`;
          } else {
            patch = { universe: first.universe, address: first.address };
          }
        }
        if (conflict) {
          conflicts++;
          warn(`${label}: imported unpatched, ${conflict}`);
        }
      }
    }
    if (patch) addSpan(patch, mode.footprint, `${number} "${label}"`);

    const position = options.positions ? pose.position : (existing?.position ?? zero);
    const rotation = options.positions ? pose.rotation : (existing?.rotation ?? zero);
    const tags = [
      ...(existing?.tags ?? []).filter((t) => !t.startsWith(MVR_TAG_PREFIX)),
      ...(entry.uuid ? [`${MVR_TAG_PREFIX}${entry.uuid}`] : []),
    ];
    const name = label === entry.uuid || !entry.name ? `${profile.shortName} ${number}` : label;
    const draft = {
      ...(existing ?? {}),
      id: existing?.id ?? newId<FixtureId>(),
      number,
      name,
      profileId: profile.id,
      modeId: mode.id,
      patch,
      position,
      rotation,
      ...(tags.length > 0 ? { tags } : {}),
    };
    const after = fixtureSchema.parse(draft);
    writes.push({ after, before: existing ?? null });
    previews.push({
      ...base,
      name,
      number,
      action: existing ? 'update' : 'add',
      patch,
      position,
      rotation,
      ...(conflict ? { conflict } : {}),
    });
  }
  if (skippedProfiles.size > 0) {
    warn(
      `Fixtures were skipped for lack of a profile: ${[...skippedProfiles].slice(0, 5).join(', ')}`,
    );
  }

  // ---- geometry --------------------------------------------------------------------------
  const geometry: MvrGeometryPreview[] = [];
  let usable = 0;
  const byFile = new Map<string, MvrGeometryPreview>();
  for (const g of doc.geometries) {
    const file = doc.resolved.get(g.file) ?? g.file;
    let item = byFile.get(file);
    if (!item) {
      const ext = extOf(file);
      const size = doc.files.find((f) => f.name === file)?.size;
      item = {
        name: g.name,
        file,
        format: ext || 'unknown',
        instances: 0,
        bytes: size ?? 0,
        status: 'used',
      };
      if (size === undefined) {
        item.status = 'skipped';
        item.reason = 'the file is not in the archive';
      } else if (ext !== 'glb') {
        item.status = 'skipped';
        item.reason = `skipped, unsupported format (.${ext || '?'})`;
      }
      byFile.set(file, item);
      geometry.push(item);
    }
    item.instances++;
    if (item.status === 'used') usable++;
  }

  let room: MvrPlan['room'];
  if (options.roomModel && usable > 0) {
    for (const [file, reason] of doc.room.rejected) {
      const item = byFile.get(file);
      if (item) Object.assign(item, { status: 'skipped', reason });
    }
    for (const warning of doc.room.warnings) warn(warning);
    if (doc.room.glb) room = { name: 'MVR scene', glb: doc.room.glb };
  } else if (options.roomModel && doc.geometries.length > 0) {
    warn('No geometry in a supported format (.glb); the room model was not imported');
  }

  const profilesImported = options.fixtures === 'skip' ? 0 : newProfiles.length;
  const counts = { add: 0, update: 0, skip: 0 };
  for (const p of previews) counts[p.action]++;
  return {
    preview: {
      ...(doc.version ? { version: doc.version } : {}),
      fixtures: previews,
      geometry,
      warnings,
      summary: {
        fixtures: previews.length,
        ...counts,
        profilesImported,
        patchConflicts: conflicts,
        roomModel: room !== undefined,
      },
    },
    newProfiles: options.fixtures === 'skip' ? [] : newProfiles,
    writes,
    ...(room ? { room } : {}),
  };
}
