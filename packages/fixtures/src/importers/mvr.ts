import { IDENTITY_MATRIX, composeMatrices, parseMvrMatrix } from '@beacon/core';
import type { MvrMatrix } from '@beacon/core';
import { strFromU8, unzipSync } from 'fflate';
import { ImportError } from '../types.js';
import { cleanText, truncate } from '../util.js';
import { attr, child, children, parseXml, text } from '../xml.js';
import type { XmlNode } from '../xml.js';

// My Virtual Rig (MVR, DIN 15801 / GDTF-Spec): a zip with `GeneralSceneDescription.xml`,
// the GDTF files of the fixtures and geometry files (`.3ds`, `.glb`). This module reads the
// structure; turning it into Beacon fixtures happens in the server.

/** Largest `GeneralSceneDescription.xml` read (bytes). */
export const MAX_MVR_DESCRIPTION_BYTES = 16 * 1024 * 1024;
/** Largest single embedded file read with {@link MvrDocument.read} (bytes). */
export const MAX_MVR_ENTRY_BYTES = 64 * 1024 * 1024;

/** One DMX address of a fixture (MVR allows one per DMX break). */
export interface MvrAddress {
  break: number;
  /** 1-based universe. */
  universe: number;
  /** 1..512. */
  address: number;
}

export interface MvrFixtureEntry {
  uuid: string;
  name: string;
  /** Name of the layer the fixture is on. */
  layer: string;
  /** World matrix (parents composed), origin in millimeters. */
  matrix: MvrMatrix;
  /** The `GDTFSpec` file name. */
  gdtfSpec?: string;
  gdtfMode?: string;
  /** Patch; empty when the fixture is not addressed. */
  addresses: MvrAddress[];
  /** `FixtureID` text (the console's fixture/channel number, often numeric). */
  fixtureId?: string;
  /** `FixtureIDNumeric` (MVR 1.6) or a numeric `FixtureID`, else a numeric `UnitNumber`. */
  number?: number;
}

export interface MvrGeometryEntry {
  /** Name of the scene object / truss. */
  name: string;
  uuid: string;
  kind: string;
  /** Path of the geometry file in the archive. */
  file: string;
  /** World matrix (parents and the geometry's own matrix composed), origin in millimeters. */
  matrix: MvrMatrix;
}

export interface MvrFileEntry {
  name: string;
  size: number;
}

export interface MvrDocument {
  /** `verMajor.verMinor`. */
  version?: string;
  fixtures: MvrFixtureEntry[];
  geometries: MvrGeometryEntry[];
  /** Every file in the archive. */
  files: MvrFileEntry[];
  warnings: string[];
  /** Read one file of the archive (undefined when it is missing or too large). */
  read(name: string): Uint8Array | undefined;
  /**
   * The archive path of a file named in the description (`GDTFSpec`, geometry `fileName`),
   * matched exactly, then case-insensitively, then with `.gdtf` appended.
   */
  resolveFile(name: string): string | undefined;
}

/** `{"1": ...}` absolute address (1 = universe 1 address 1) or `universe.address`. */
export function parseMvrAddress(
  raw: string,
  dmxBreak: number,
): { address: MvrAddress | null; warning?: string } {
  const value = raw.trim();
  if (value === '') return { address: null };
  const dotted = /^(\d+)\.(\d+)$/.exec(value);
  if (dotted) {
    const universe = Number(dotted[1]);
    const address = Number(dotted[2]);
    if (universe < 1 || address < 1 || address > 512) {
      return { address: null, warning: `address "${value}" is not a valid universe.address` };
    }
    return { address: { break: dmxBreak, universe, address } };
  }
  if (/^\d+$/.test(value)) {
    const absolute = Number(value);
    if (absolute === 0) return { address: null };
    return {
      address: {
        break: dmxBreak,
        universe: Math.floor((absolute - 1) / 512) + 1,
        address: ((absolute - 1) % 512) + 1,
      },
    };
  }
  return { address: null, warning: `address "${value}" is not a number` };
}

function numberOf(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim();
  return /^\d{1,9}$/.test(v) && Number(v) >= 1 ? Number(v) : undefined;
}

function matrixOf(node: XmlNode | undefined, warnings: string[], what: string): MvrMatrix {
  const matrixNode = child(node, 'Matrix');
  if (!matrixNode) return IDENTITY_MATRIX;
  const parsed = parseMvrMatrix(text(matrixNode));
  if (!parsed) {
    warnings.push(`${what}: unreadable Matrix, placed at the origin`);
    return IDENTITY_MATRIX;
  }
  return parsed;
}

const textOf = (node: XmlNode | undefined, tag: string): string | undefined => {
  const value = text(child(node, tag));
  return value === '' ? undefined : value;
};

interface SymbolDef {
  geometries: { file: string; matrix: MvrMatrix }[];
}

/** Geometry-carrying element types of the scene description. */
const GEOMETRY_TAGS = new Set(['SceneObject', 'Truss', 'Support', 'VideoScreen', 'Projector']);

/** Parse an MVR archive. Throws {@link ImportError} when it is not an MVR file. */
export function parseMvr(zip: Uint8Array): MvrDocument {
  const files: MvrFileEntry[] = [];
  try {
    unzipSync(zip, {
      filter: (f) => {
        if (!f.name.endsWith('/')) files.push({ name: f.name, size: f.originalSize });
        return false;
      },
    });
  } catch {
    throw new ImportError('not a valid MVR (zip) file');
  }
  const descriptionName = files.find(
    (f) => f.name.toLowerCase() === 'generalscenedescription.xml',
  )?.name;
  if (!descriptionName) throw new ImportError('the MVR archive has no GeneralSceneDescription.xml');

  const read = (name: string): Uint8Array | undefined => {
    const entry = files.find((f) => f.name === name);
    if (!entry || entry.size > MAX_MVR_ENTRY_BYTES) return undefined;
    // An archive can list the same name many times: only the entry checked above is unpacked.
    let taken = false;
    try {
      return unzipSync(zip, {
        filter: (f) => {
          if (taken || f.name !== name) return false;
          taken = true;
          return true;
        },
      })[name];
    } catch {
      return undefined;
    }
  };

  const descriptionEntry = files.find((f) => f.name === descriptionName);
  if ((descriptionEntry?.size ?? 0) > MAX_MVR_DESCRIPTION_BYTES) {
    throw new ImportError('GeneralSceneDescription.xml is too large');
  }
  const descriptionBytes = read(descriptionName);
  if (!descriptionBytes) throw new ImportError('GeneralSceneDescription.xml cannot be read');
  const root = parseXml(strFromU8(descriptionBytes), 'GeneralSceneDescription');

  const warnings: string[] = [];
  const fixtures: MvrFixtureEntry[] = [];
  const geometries: MvrGeometryEntry[] = [];

  const byLower = new Map<string, string>();
  for (const f of files) byLower.set(f.name.toLowerCase(), f.name);
  const resolveFile = (name: string): string | undefined => {
    const clean = name.trim().replaceAll('\\', '/');
    if (clean === '') return undefined;
    const candidates = [clean, `${clean}.gdtf`];
    for (const c of candidates) if (files.some((f) => f.name === c)) return c;
    for (const c of candidates) {
      const hit = byLower.get(c.toLowerCase());
      if (hit) return hit;
    }
    return undefined;
  };

  const scene = child(root, 'Scene');
  const symdefs = new Map<string, SymbolDef>();
  for (const symdef of children(child(scene, 'AUXData'), 'Symdef')) {
    const uuid = attr(symdef, 'uuid');
    if (!uuid) continue;
    const list = child(symdef, 'ChildList');
    symdefs.set(uuid, {
      geometries: children(list, 'Geometry3D').flatMap((g) => {
        const file = attr(g, 'fileName');
        return file ? [{ file, matrix: matrixOf(g, warnings, `symbol ${uuid}`) }] : [];
      }),
    });
  }

  const addGeometries = (node: XmlNode, kind: string, world: MvrMatrix): void => {
    const name = cleanText(attr(node, 'name') ?? '') || kind;
    const uuid = attr(node, 'uuid') ?? '';
    const holder = child(node, 'Geometries');
    for (const g of children(holder, 'Geometry3D')) {
      const file = attr(g, 'fileName');
      if (!file) continue;
      geometries.push({
        name,
        uuid,
        kind,
        file,
        matrix: composeMatrices(world, matrixOf(g, warnings, `"${name}" geometry`)),
      });
    }
    for (const sym of children(holder, 'Symbol')) {
      const def = symdefs.get(attr(sym, 'symdef') ?? '');
      if (!def) {
        warnings.push(`"${name}": unknown symbol definition, skipped`);
        continue;
      }
      const symWorld = composeMatrices(world, matrixOf(sym, warnings, `"${name}" symbol`));
      for (const g of def.geometries) {
        geometries.push({
          name,
          uuid,
          kind,
          file: g.file,
          matrix: composeMatrices(symWorld, g.matrix),
        });
      }
    }
  };

  const addFixture = (node: XmlNode, layer: string, world: MvrMatrix): void => {
    const uuid = attr(node, 'uuid') ?? '';
    const addresses: MvrAddress[] = [];
    const name = truncate(cleanText(attr(node, 'name') ?? ''), 200);
    for (const a of children(child(node, 'Addresses'), 'Address')) {
      const breakValue = Number(attr(a, 'break') ?? '0');
      const parsed = parseMvrAddress(text(a), Number.isFinite(breakValue) ? breakValue : 0);
      if (parsed.warning) warnings.push(`fixture "${name}": ${parsed.warning}`);
      if (parsed.address) addresses.push(parsed.address);
    }
    const fixtureId = textOf(node, 'FixtureID');
    const entry: MvrFixtureEntry = {
      uuid,
      name,
      layer,
      matrix: world,
      addresses,
    };
    const spec = textOf(node, 'GDTFSpec');
    if (spec) entry.gdtfSpec = spec;
    const mode = textOf(node, 'GDTFMode');
    if (mode) entry.gdtfMode = mode;
    if (fixtureId !== undefined) entry.fixtureId = fixtureId;
    const number =
      numberOf(textOf(node, 'FixtureIDNumeric')) ??
      numberOf(fixtureId) ??
      numberOf(textOf(node, 'UnitNumber'));
    if (number !== undefined) entry.number = number;
    fixtures.push(entry);
  };

  const walk = (
    list: XmlNode | undefined,
    layer: string,
    parent: MvrMatrix,
    depth: number,
  ): void => {
    if (!list || depth > 32) return;
    for (const tag of Object.keys(list)) {
      if (tag.startsWith('@_') || tag.startsWith('#')) continue;
      for (const node of children(list, tag)) {
        const world = composeMatrices(
          parent,
          matrixOf(node, warnings, `${tag} "${attr(node, 'name') ?? ''}"`),
        );
        if (tag === 'Fixture') {
          addFixture(node, layer, world);
          continue;
        }
        if (GEOMETRY_TAGS.has(tag)) addGeometries(node, tag, world);
        walk(child(node, 'ChildList'), layer, world, depth + 1);
      }
    }
  };

  for (const layer of children(child(scene, 'Layers'), 'Layer')) {
    const layerName = cleanText(attr(layer, 'name') ?? '') || 'Layer';
    walk(
      child(layer, 'ChildList'),
      layerName,
      matrixOf(layer, warnings, `layer "${layerName}"`),
      0,
    );
  }

  const doc: MvrDocument = { fixtures, geometries, files, warnings, read, resolveFile };
  const major = attr(root, 'verMajor');
  const minor = attr(root, 'verMinor');
  if (major !== undefined) doc.version = minor !== undefined ? `${major}.${minor}` : major;
  return doc;
}
