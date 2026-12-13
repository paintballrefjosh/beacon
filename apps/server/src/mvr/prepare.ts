import { createHash } from 'node:crypto';
import { beaconToGltf } from '@beacon/core';
import type { FixtureProfile, MvrMatrix, Vec3 } from '@beacon/core';
import { ImportError, importGdtf, parseMvr } from '@beacon/fixtures';
import type { MvrDocument, MvrFileEntry } from '@beacon/fixtures';
import { sniffPlanImage } from '../import-worker/sniff-image.js';
import { MAX_MERGED_NODES, mergeGlb, parseGltf } from '../scene/gltf.js';
import type { ProfileResourceFile } from '../uploads.js';

/** A GDTF profile the import adds, with the pictures that go with it. */
export interface PlannedProfile {
  profile: FixtureProfile;
  images: ProfileResourceFile[];
}

/** A GDTF of the archive: the converted profile, or why it cannot be used. */
export interface PreparedGdtf {
  planned?: PlannedProfile;
  warnings: string[];
  reason?: string;
}

/**
 * Everything an MVR import needs from the uploaded file, unpacked and converted once. It is plain
 * data, so the import worker can hand it to the server, and planning with it is quick.
 */
export interface PreparedMvr extends Pick<
  MvrDocument,
  'version' | 'fixtures' | 'geometries' | 'warnings'
> {
  files: MvrFileEntry[];
  /** File names as the description writes them -> archive paths. */
  resolved: Map<string, string>;
  /** The GDTF files the fixtures use, by archive path. */
  gdtfs: Map<string, PreparedGdtf>;
  /** The merged room model, and what was left out of it. */
  room: { glb?: Uint8Array; rejected: Map<string, string>; warnings: string[] };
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

/** mm -> meters node matrix for a y-up merged scene (see `mergeGlb`): `A^-1 * M * A`. */
export function geometryNodeMatrix(m: MvrMatrix): number[] {
  const neg = (v: Vec3): Vec3 => ({ x: -v.x, y: -v.y, z: -v.z });
  const g = beaconToGltf;
  const cols = [g(m.u), g(m.w), g(neg(m.v))];
  const t = g({ x: m.o.x * 0.001, y: m.o.y * 0.001, z: m.o.z * 0.001 });
  const z = (n: number): number => (n === 0 ? 0 : n);
  return [...cols.flatMap((c) => [z(c.x), z(c.y), z(c.z), 0]), z(t.x), z(t.y), z(t.z), 1];
}

/** Lower-case file extension without the dot. */
export const extOf = (file: string): string => {
  const m = /\.([A-Za-z0-9]+)$/.exec(file);
  return m?.[1]?.toLowerCase() ?? '';
};

/** Unpack an MVR file. Throws `ImportError` when it is not one. Slow: run it in the worker. */
export function prepareMvr(bytes: Uint8Array, maxModelBytes: number): PreparedMvr {
  const doc = parseMvr(bytes);
  const resolved = new Map<string, string>();
  const gdtfs = new Map<string, PreparedGdtf>();
  for (const { gdtfSpec } of doc.fixtures) {
    if (!gdtfSpec || resolved.has(gdtfSpec)) continue;
    const file = doc.resolveFile(gdtfSpec);
    if (!file) continue;
    resolved.set(gdtfSpec, file);
    if (!gdtfs.has(file)) gdtfs.set(file, prepareGdtf(doc, file));
  }
  for (const { file } of doc.geometries) {
    const path = doc.resolveFile(file);
    if (path) resolved.set(file, path);
  }
  return {
    ...(doc.version !== undefined ? { version: doc.version } : {}),
    fixtures: doc.fixtures,
    geometries: doc.geometries,
    files: doc.files,
    warnings: doc.warnings,
    resolved,
    gdtfs,
    room: buildRoom(doc, maxModelBytes),
  };
}

/** Roughly how much memory a prepared file keeps (for the upload store's budget). */
export function preparedSize(doc: PreparedMvr): number {
  let size = doc.room.glb?.length ?? 0;
  size += (doc.fixtures.length + doc.geometries.length + doc.files.length) * 1024;
  for (const { planned } of doc.gdtfs.values()) {
    size += 256 * 1024;
    for (const image of planned?.images ?? []) size += image.bytes.length;
  }
  return size;
}

function prepareGdtf(doc: MvrDocument, file: string): PreparedGdtf {
  const bytes = doc.read(file);
  if (!bytes) return { warnings: [], reason: `${file} cannot be read` };
  try {
    const seed = `mvr:${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}`;
    const result = importGdtf(bytes, { idSeed: seed });
    return {
      planned: keepProfileImages(result.profile, result.resources.imageFiles),
      warnings: result.warnings.slice(0, 5),
    };
  } catch (error) {
    if (!(error instanceof ImportError)) throw error;
    return { warnings: [], reason: `${file} is not a usable GDTF (${error.message})` };
  }
}

function buildRoom(doc: MvrDocument, maxModelBytes: number): PreparedMvr['room'] {
  const rejected = new Map<string, string>();
  const warnings: string[] = [];
  // Every distinct file is read once; instances share the bytes so `mergeGlb` stores it once.
  const bytesByFile = new Map<string, Uint8Array | null>();
  const placements: { glb: Uint8Array; name: string; matrix: number[] }[] = [];
  const reject = (file: string, reason: string): void => {
    rejected.set(file, reason);
    warnings.push(`${file}: ${reason}`);
  };
  for (const geometry of doc.geometries) {
    const file = doc.resolveFile(geometry.file);
    if (!file || extOf(file) !== 'glb') continue;
    let bytes = bytesByFile.get(file);
    if (bytes === undefined) {
      bytes = doc.read(file) ?? null;
      if (bytes) {
        try {
          const parsed = parseGltf(bytes);
          if (parsed.format !== 'glb') throw new Error('not a binary glTF');
        } catch (error) {
          bytes = null;
          reject(
            file,
            `skipped, not a usable GLB (${error instanceof Error ? error.message : 'invalid'})`,
          );
        }
      } else {
        reject(file, 'skipped, the file cannot be read');
      }
      bytesByFile.set(file, bytes);
    }
    if (bytes) {
      placements.push({
        glb: bytes,
        name: geometry.name,
        matrix: geometryNodeMatrix(geometry.matrix),
      });
    }
  }
  const without = { rejected, warnings };
  if (placements.length === 0) return without;
  if (placements.length > MAX_MERGED_NODES / 4) {
    warnings.push('Too many geometry objects for one room model; the room model was not imported');
    return without;
  }
  try {
    const merged = mergeGlb(placements);
    if (merged.glb.length > maxModelBytes) {
      warnings.push(
        `The merged room model is ${Math.round(merged.glb.length / 1048576)} MB, over the limit; it was not imported`,
      );
      return without;
    }
    if (merged.dropped.length > 0) {
      warnings.push(`Dropped from the room model: ${merged.dropped.join(', ')}`);
    }
    return { ...without, glb: merged.glb };
  } catch (error) {
    warnings.push(
      `The room model could not be built: ${error instanceof Error ? error.message : 'invalid geometry'}`,
    );
    return without;
  }
}
