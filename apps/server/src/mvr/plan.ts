import { createHash } from 'node:crypto';
import { beaconToGltf, fixtureSchema, matrixToPose, newId } from '@beacon/core';
import type {
  Fixture,
  FixtureId,
  FixtureProfile,
  MvrFixturePreview,
  MvrGeometryPreview,
  MvrImportOptions,
  MvrMatrix,
  MvrPreview,
  Patch,
  Vec3,
} from '@beacon/core';
import { ImportError, importGdtf } from '@beacon/fixtures';
import type { MvrDocument } from '@beacon/fixtures';
import { sniffPlanImage } from '../http/routes-plan.js';
import { MAX_MERGED_NODES, mergeGlb, parseGltf } from '../scene/gltf.js';
import type { ProfileResourceFile } from '../uploads.js';

/** The tag that links a fixture to its MVR `uuid` (re-imports update it in place). */
export const MVR_TAG_PREFIX = 'mvr:';

const MAX_WARNINGS = 200;

export interface PlanMvrArgs {
  doc: MvrDocument;
  options: MvrImportOptions;
  /** The profiles and fixtures of the venue as they are now. */
  profiles: readonly FixtureProfile[];
  fixtures: readonly Fixture[];
  maxModelBytes: number;
}

/** A GDTF profile the import adds, with the pictures that go with it. */
export interface PlannedProfile {
  profile: FixtureProfile;
  images: ProfileResourceFile[];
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

/**
 * Keep the images of an imported GDTF that really are PNG/JPEG/WebP/SVG (judged by content) and
 * drop the `image` reference of every slot whose picture was not kept.
 */
export function keepProfileImages(
  profile: FixtureProfile,
  files: Record<string, Uint8Array> | undefined,
): PlannedProfile {
  const images: ProfileResourceFile[] = [];
  const kept = new Set<string>();
  for (const [name, bytes] of Object.entries(files ?? {})) {
    const mime = sniffPlanImage(bytes);
    if (!mime) continue;
    images.push({ name, mime, bytes });
    kept.add(name);
  }
  if (!profile.wheels) return { profile, images };
  const wheels = profile.wheels.map((wheel) => ({
    ...wheel,
    slots: wheel.slots.map((slot) => {
      if (slot.image === undefined || kept.has(slot.image)) return slot;
      const { image: _dropped, ...rest } = slot;
      return rest;
    }),
  }));
  return { profile: { ...profile, wheels }, images };
}

interface ResolvedProfile {
  status: 'matched' | 'imported' | 'missing';
  profile?: FixtureProfile;
  planned?: PlannedProfile;
  reason?: string;
}

/** mm -> meters node matrix for a y-up merged scene (see `mergeGlb`): `A^-1 * M * A`. */
export function geometryNodeMatrix(m: MvrMatrix): number[] {
  const neg = (v: Vec3): Vec3 => ({ x: -v.x, y: -v.y, z: -v.z });
  const g = beaconToGltf;
  const cols = [g(m.u), g(m.w), g(neg(m.v))];
  const t = g({ x: m.o.x * 0.001, y: m.o.y * 0.001, z: m.o.z * 0.001 });
  const z = (n: number): number => (n === 0 ? 0 : n);
  return [...cols.flatMap((c) => [z(c.x), z(c.y), z(c.z), 0]), z(t.x), z(t.y), z(t.z), 1];
}

const extOf = (file: string): string => {
  const m = /\.([A-Za-z0-9]+)$/.exec(file);
  return m?.[1]?.toLowerCase() ?? '';
};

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
    const file = doc.resolveFile(spec);
    if (file) {
      const known = plannedByFile.get(file);
      if (known) return known;
      const bytes = doc.read(file);
      let resolved: ResolvedProfile;
      if (!bytes) {
        resolved = { status: 'missing', reason: `${file} cannot be read` };
      } else {
        try {
          const seed = `mvr:${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}`;
          const result = importGdtf(bytes, { idSeed: seed });
          const existing = findExisting(result.profile, args.profiles);
          const inPlan = findExisting(
            result.profile,
            newProfiles.map((p) => p.profile),
          );
          if (existing) {
            resolved = { status: 'matched', profile: existing };
          } else if (inPlan) {
            resolved = { status: 'imported', profile: inPlan };
          } else {
            const planned = keepProfileImages(result.profile, result.resources.imageFiles);
            for (const w of result.warnings.slice(0, 5)) warn(`${file}: ${w}`);
            newProfiles.push(planned);
            resolved = { status: 'imported', profile: planned.profile, planned };
          }
        } catch (error) {
          if (!(error instanceof ImportError)) throw error;
          resolved = {
            status: 'missing',
            reason: `${file} is not a usable GDTF (${error.message})`,
          };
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
  const usable: { name: string; file: string; matrix: MvrMatrix }[] = [];
  const byFile = new Map<string, MvrGeometryPreview>();
  for (const g of doc.geometries) {
    const file = doc.resolveFile(g.file) ?? g.file;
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
    if (item.status === 'used') usable.push({ name: g.name, file, matrix: g.matrix });
  }

  let room: MvrPlan['room'];
  if (options.roomModel && usable.length > 0) {
    room = buildRoom(doc, usable, geometry, args.maxModelBytes, warn);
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

function buildRoom(
  doc: MvrDocument,
  usable: { name: string; file: string; matrix: MvrMatrix }[],
  geometry: MvrGeometryPreview[],
  maxModelBytes: number,
  warn: (message: string) => void,
): MvrPlan['room'] {
  // Every distinct file is read once; instances share the bytes so `mergeGlb` stores it once.
  const bytesByFile = new Map<string, Uint8Array | null>();
  const placements: { glb: Uint8Array; name: string; matrix: number[] }[] = [];
  const reject = (file: string, reason: string): void => {
    for (const item of geometry) {
      if (item.file === file) {
        item.status = 'skipped';
        item.reason = reason;
      }
    }
    warn(`${file}: ${reason}`);
  };
  for (const u of usable) {
    let bytes = bytesByFile.get(u.file);
    if (bytes === undefined) {
      bytes = doc.read(u.file) ?? null;
      if (bytes) {
        try {
          const parsed = parseGltf(bytes);
          if (parsed.format !== 'glb') throw new Error('not a binary glTF');
        } catch (error) {
          bytes = null;
          reject(
            u.file,
            `skipped, not a usable GLB (${error instanceof Error ? error.message : 'invalid'})`,
          );
        }
      } else {
        reject(u.file, 'skipped, the file cannot be read');
      }
      bytesByFile.set(u.file, bytes);
    }
    if (bytes) placements.push({ glb: bytes, name: u.name, matrix: geometryNodeMatrix(u.matrix) });
  }
  if (placements.length === 0) return undefined;
  if (placements.length > MAX_MERGED_NODES / 4) {
    warn('Too many geometry objects for one room model; the room model was not imported');
    return undefined;
  }
  try {
    const merged = mergeGlb(placements);
    if (merged.glb.length > maxModelBytes) {
      warn(
        `The merged room model is ${Math.round(merged.glb.length / 1048576)} MB, over the limit; it was not imported`,
      );
      return undefined;
    }
    if (merged.dropped.length > 0) {
      warn(`Dropped from the room model: ${merged.dropped.join(', ')}`);
    }
    return { name: 'MVR scene', glb: merged.glb };
  } catch (error) {
    warn(
      `The room model could not be built: ${error instanceof Error ? error.message : 'invalid geometry'}`,
    );
    return undefined;
  }
}
