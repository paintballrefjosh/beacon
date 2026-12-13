import { fixtureProfileSchema } from '@beacon/core';
import type {
  Capability,
  CellDef,
  ChannelDef,
  Emitter,
  FixtureMode,
  FixtureProfile,
  Wheel,
  WheelSlot,
} from '@beacon/core';
import { strFromU8, unzipSync } from 'fflate';
import { bumpAttribute, customAttribute, isStandardGdtfAttribute } from '../attribute-map.js';
import { IdSource } from '../ids.js';
import { formatIssues } from '../native.js';
import { ImportError } from '../types.js';
import type { ImportOptions, ImportResult } from '../types.js';
import { WarningSink, clamp, cleanText, maxDmx, round, slugify, truncate } from '../util.js';
import { attr, child, children, numAttr, parseXml } from '../xml.js';
import type { XmlNode } from '../xml.js';

export type GdtfImportOptions = ImportOptions;

/**
 * Largest `description.xml` read (bytes, unpacked). Real ones are well under this; a tiny archive can
 * unpack to gigabytes, and parsing that would exhaust the server's memory.
 */
export const MAX_GDTF_DESCRIPTION_BYTES = 16 * 1024 * 1024;
/** Largest wheel image kept from a GDTF archive (bytes). */
export const MAX_GDTF_IMAGE_BYTES = 1024 * 1024;
/** Most wheel images, and most bytes of them, kept from one GDTF archive. */
export const MAX_GDTF_IMAGES = 128;
export const MAX_GDTF_IMAGE_TOTAL_BYTES = 12 * 1024 * 1024;

const IMAGE_FILE = /^wheels\/[^/]+\.(png|svg)$/i;

/** Files in the archive that a UI may want to keep next to the profile (not part of `FixtureProfile`). */
export interface GdtfResources {
  thumbnail?: string;
  /**
   * The wheel images kept from the archive, by archive path (`wheels/Gobo1.png`): PNG or SVG
   * files within the size limits ({@link MAX_GDTF_IMAGE_BYTES}). Their names are also what
   * `WheelSlot.image` refers to. Not checked for content: callers validate what they store.
   */
  imageFiles?: Record<string, Uint8Array>;
  /** Wheel slot images (`wheels/<name>.png`), the target of `WheelSlot.mediaRef`. */
  wheelImages: string[];
  /** 3D model files (`models/...`); also stored in `profile.resources`. */
  models: string[];
}

export interface GdtfImportResult extends ImportResult {
  resources: GdtfResources;
}

// ---- small parsers ---------------------------------------------------------------------

/** A GDTF `DMXValue` `x/n[s]` expressed in a channel of `bytes` bytes. */
export function parseGdtfDmx(raw: string | undefined, bytes: number): number | undefined {
  if (raw === undefined) return undefined;
  const m = /^\s*(\d+)\s*(?:\/\s*(\d+)\s*(s?))?\s*$/.exec(raw);
  if (!m?.[1]) return undefined;
  const x = Number(m[1]);
  const n = m[2] === undefined ? bytes : Math.max(1, Number(m[2]));
  const shifting = m[3] === 's';
  const top = maxDmx(bytes);
  if (n === bytes) return Math.min(x, top);
  if (n > bytes) return Math.min(top, Math.floor(x / 256 ** (n - bytes)));
  if (shifting) return Math.min(top, x * 256 ** (bytes - n));
  return Math.min(top, Math.round((x * top) / maxDmx(n)));
}

function parseVec3Matrix(raw: string | undefined): [number, number, number] {
  if (!raw) return [0, 0, 0];
  const rows = [...raw.matchAll(/\{([^}]*)\}/g)].map((m) =>
    (m[1] ?? '').split(',').map((v) => Number(v.trim())),
  );
  const t = (i: number): number => {
    const v = rows[i]?.[3];
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  };
  return [t(0), t(1), t(2)];
}

function parseCie(raw: string | undefined): { x: number; y: number; Y: number } | undefined {
  if (!raw) return undefined;
  const parts = raw.split(',').map((s) => Number(s.trim()));
  const [x, y, Y] = parts;
  if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y) || y <= 0) {
    return undefined;
  }
  return { x, y, Y: Number.isFinite(Y) ? (Y as number) : 100 };
}

/** sRGB swatch (`#rrggbb`) for a CIE xy chromaticity, normalised to full brightness. */
export function cieToHex(x: number, y: number): string {
  const X = x / y;
  const Z = (1 - x - y) / y;
  const lin = [
    3.2406 * X - 1.5372 - 0.4986 * Z,
    -0.9689 * X + 1.8758 + 0.0415 * Z,
    0.0557 * X - 0.204 + 1.057 * Z,
  ].map((v) => Math.max(0, v));
  const max = Math.max(...lin, 1e-9);
  return `#${lin
    .map((v) => {
      const c = v / max;
      const g = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
      return Math.round(clamp(g, 0, 1) * 255)
        .toString(16)
        .padStart(2, '0');
    })
    .join('')}`;
}

const UNIT_OF_PHYSICAL: Readonly<Record<string, string>> = {
  Angle: 'deg',
  AngularSpeed: 'deg/s',
  Frequency: 'Hz',
  Time: 's',
  Length: 'm',
  Temperature: 'K',
  Percent: '%',
  LuminousFlux: 'lm',
  LuminousIntensity: 'cd',
  Mass: 'kg',
  Speed: 'm/s',
};

const GEOMETRY_TAGS = [
  'Geometry',
  'Axis',
  'FilterBeam',
  'FilterColor',
  'FilterGobo',
  'FilterShaper',
  'Beam',
  'MediaServerLayer',
  'MediaServerCamera',
  'MediaServerMaster',
  'Display',
  'GeometryReference',
  'Laser',
  'WiringObject',
  'Inventory',
  'Structure',
  'Support',
  'Magnet',
] as const;

interface Geo {
  name: string;
  type: string;
  node: XmlNode;
  children: Geo[];
  /** Translation relative to the parent, in meters. */
  translation: [number, number, number];
  /** Referenced top-level geometry (GeometryReference only). */
  target?: string;
  /** DMX break number -> 1-based DMX offset (GeometryReference only). */
  breaks: Map<number, number>;
}

function buildGeo(node: XmlNode, type: string): Geo {
  const geo: Geo = {
    name: attr(node, 'Name') ?? type,
    type,
    node,
    children: [],
    translation: parseVec3Matrix(attr(node, 'Position')),
    breaks: new Map(),
  };
  if (type === 'GeometryReference') {
    const target = attr(node, 'Geometry');
    if (target) geo.target = target;
    for (const b of children(node, 'Break')) {
      const brk = Number(attr(b, 'DMXBreak') ?? 1);
      const rawOffset = attr(b, 'DMXOffset') ?? '1';
      const offset = Number(rawOffset.includes('.') ? rawOffset.split('.').pop() : rawOffset);
      if (Number.isInteger(brk) && Number.isFinite(offset)) geo.breaks.set(brk, offset);
    }
  }
  for (const tag of GEOMETRY_TAGS) {
    for (const c of children(node, tag)) geo.children.push(buildGeo(c, tag));
  }
  return geo;
}

function walkGeo(
  geo: Geo,
  fn: (g: Geo, position: [number, number, number]) => void,
  base: [number, number, number] = [0, 0, 0],
): void {
  const pos: [number, number, number] = [
    base[0] + geo.translation[0],
    base[1] + geo.translation[1],
    base[2] + geo.translation[2],
  ];
  fn(geo, pos);
  for (const c of geo.children) walkGeo(c, fn, pos);
}

interface FunctionInfo {
  name: string;
  attribute: string;
  from: number;
  /** Inclusive end, filled in after sorting. */
  to: number;
  physicalFrom?: number;
  physicalTo?: number;
  wheel?: string;
  emitter?: string;
  defaultValue?: number;
  sets: {
    from: number;
    to: number;
    name: string;
    physicalFrom?: number;
    physicalTo?: number;
    slot?: number;
  }[];
}

/** A human label for a DMX channel: its explicit name, else its first channel function's name. */
function channelLabel(node: XmlNode, attribute: string): string | undefined {
  const explicit = cleanText(attr(node, 'Name') ?? '');
  if (explicit) return truncate(explicit, 200);
  const fn = children(children(node, 'LogicalChannel')[0], 'ChannelFunction')[0];
  const name = cleanText(attr(fn, 'Name') ?? '');
  if (name && name !== attribute) return truncate(name, 200);
  return undefined;
}

function wheelKindFromAttribute(attribute: string): Wheel['kind'] | undefined {
  if (/^Color\d*(Wheel|$)/.test(attribute) || /^Color\d+/.test(attribute)) return 'color';
  if (/^Gobo/.test(attribute)) return 'gobo';
  if (/^AnimationWheel/.test(attribute)) return 'animation';
  return undefined;
}

function capabilityKind(
  attribute: string,
  name: string,
  hasWheelSlot: boolean,
): Capability['kind'] {
  const n = name.toLowerCase();
  if (/^open$/.test(n)) return 'open';
  if (/^closed?$/.test(n) && !/^Dimmer/.test(attribute)) return 'closed';
  if (hasWheelSlot) return 'slot';
  if (/^Shutter\d*Strobe|^Strobe/.test(attribute)) return 'strobe';
  if (/Spin|Rotate|PosRotate|WheelRandom|Shake/.test(attribute)) return 'rotation';
  if (/^Effects|^PositionEffect|^AnimationSystem/.test(attribute)) return 'effect';
  if (/^ColorMacro|^Prism\d*Macro/.test(attribute)) return 'macro';
  if (/Reset$/.test(attribute)) return 'reset';
  if (attribute === 'NoFeature') return 'other';
  return 'generic';
}

/** The kept image file for a slot's `MediaFileName` (GDTF omits the extension: `.png` or `.svg`). */
function findWheelImage(media: string, kept: ReadonlySet<string> | undefined): string | undefined {
  if (!kept) return undefined;
  const base = media.replace(/\.(png|svg)$/i, '');
  const wanted = [`wheels/${media}`, `wheels/${base}.png`, `wheels/${base}.svg`].map((n) =>
    n.toLowerCase(),
  );
  for (const name of kept) if (wanted.includes(name.toLowerCase())) return name;
  return undefined;
}

/**
 * Convert the `description.xml` of a GDTF file (GDTF 1.0 to 1.2) to a Beacon profile.
 * Use {@link importGdtf} for a whole `.gdtf` archive.
 */
export function importGdtfXml(
  xml: string,
  options: GdtfImportOptions = {},
  archive: { files: string[]; images?: ReadonlySet<string> } = { files: [] },
): GdtfImportResult {
  const root = parseXml(xml, 'GDTF');
  const ft = child(root, 'FixtureType');
  if (!ft) throw new ImportError('GDTF description has no FixtureType');
  const warnings = new WarningSink();
  const ids = new IdSource(options.idSeed);

  const manufacturer = cleanText(attr(ft, 'Manufacturer') ?? '') || 'Unknown';
  const name = cleanText(attr(ft, 'Name') ?? '');
  const longName = cleanText(attr(ft, 'LongName') ?? '');
  const model = name || longName;
  if (!model) throw new ImportError('GDTF FixtureType has no name');

  // attribute definitions: name -> physical unit
  const attrUnit = new Map<string, string>();
  for (const a of children(child(child(ft, 'AttributeDefinitions'), 'Attributes'), 'Attribute')) {
    const n = attr(a, 'Name');
    const unit = UNIT_OF_PHYSICAL[attr(a, 'PhysicalUnit') ?? ''];
    if (n && unit) attrUnit.set(n, unit);
  }

  // filters (for wheel slot colors)
  const filterColor = new Map<string, string>();
  const physical = child(ft, 'PhysicalDescriptions');
  for (const f of children(child(physical, 'Filters'), 'Filter')) {
    const cie = parseCie(attr(f, 'Color'));
    const n = attr(f, 'Name');
    if (n && cie) filterColor.set(n, cieToHex(cie.x, cie.y));
  }

  // wheels (kind is refined from the attributes that use them)
  interface WheelDraft {
    name: string;
    slots: WheelSlot[];
    kind?: Wheel['kind'];
    hasFacets: boolean;
    hasMedia: boolean;
    hasColor: boolean;
  }
  const wheelDrafts = new Map<string, WheelDraft>();
  const wheelImages = new Set<string>();
  for (const w of children(child(ft, 'Wheels'), 'Wheel')) {
    const wName = attr(w, 'Name');
    if (!wName) continue;
    const draft: WheelDraft = {
      name: wName,
      slots: [],
      hasFacets: false,
      hasMedia: false,
      hasColor: false,
    };
    children(w, 'Slot').forEach((s, i) => {
      const slot: WheelSlot = {
        name: truncate(cleanText(attr(s, 'Name') ?? '') || `Slot ${i + 1}`, 200),
      };
      const cie = parseCie(attr(s, 'Color'));
      const filter = attr(s, 'Filter');
      const hex = filter ? filterColor.get(filter) : cie ? cieToHex(cie.x, cie.y) : undefined;
      if (hex) {
        slot.color = hex;
        // GDTF's default slot color is white: only colored slots mark a color wheel
        if (hex !== '#ffffff') draft.hasColor = true;
      }
      const media = attr(s, 'MediaFileName');
      if (media) {
        slot.mediaRef = `wheels/${media}.png`;
        wheelImages.add(`wheels/${media}.png`);
        draft.hasMedia = true;
        const kept = findWheelImage(media, archive.images);
        if (kept) slot.image = kept;
      }
      if (children(s, 'Facet').length > 0) draft.hasFacets = true;
      draft.slots.push(slot);
    });
    if (draft.slots.length > 0) wheelDrafts.set(wName, draft);
  }

  // geometry -------------------------------------------------------------------------------
  const topLevel = new Map<string, Geo>();
  for (const tag of GEOMETRY_TAGS) {
    for (const c of children(child(ft, 'Geometries'), tag)) {
      const g = buildGeo(c, tag);
      topLevel.set(g.name, g);
    }
  }
  const ownerOf = new Map<string, string>(); // geometry name -> top-level name
  const geoByName = new Map<string, { geo: Geo; position: [number, number, number] }>();
  for (const [topName, top] of topLevel) {
    walkGeo(top, (g, pos) => {
      ownerOf.set(g.name, topName);
      geoByName.set(g.name, { geo: g, position: pos });
    });
  }

  // physical (fixture level) ----------------------------------------------------------------
  const beams: Geo[] = [];
  for (const top of topLevel.values()) walkGeo(top, (g) => g.type === 'Beam' && beams.push(g));

  const emitterNodes = children(child(physical, 'Emitters'), 'Emitter');

  // modes -----------------------------------------------------------------------------------
  const usedWheelNames = new Set<string>();
  const physicalRanges = { pan: 0, tilt: 0, zoom: undefined as [number, number] | undefined };
  const emitterAttribute = new Map<string, string>();
  const modes: FixtureMode[] = [];

  children(child(ft, 'DMXModes'), 'DMXMode').forEach((modeNode, modeIndex) => {
    const modeName = cleanText(attr(modeNode, 'Name') ?? '') || `Mode ${modeIndex + 1}`;
    const rootName = attr(modeNode, 'Geometry');
    const modeRoot = (rootName ? topLevel.get(rootName) : undefined) ?? [...topLevel.values()][0];

    // references reachable from the mode's root geometry, in traversal order
    const refs: { geo: Geo; position: [number, number, number] }[] = [];
    if (modeRoot) {
      walkGeo(modeRoot, (g, pos) => {
        if (g.type === 'GeometryReference') refs.push({ geo: g, position: pos });
      });
    }

    interface Raw {
      attribute: string;
      node: XmlNode;
      bytes: number[]; // 1-based offsets relative to the geometry (coarse first)
      geometry: string;
      dmxBreak: number | 'overwrite';
    }
    const raws: Raw[] = [];
    for (const ch of children(child(modeNode, 'DMXChannels'), 'DMXChannel')) {
      const logical = children(ch, 'LogicalChannel')[0];
      const attribute = attr(logical, 'Attribute') ?? 'NoFeature';
      const offsetRaw = (attr(ch, 'Offset') ?? '').trim();
      if (offsetRaw === '' || offsetRaw.toLowerCase() === 'none') {
        warnings.add(`mode "${modeName}": virtual channel (${attribute}, no DMX offset) skipped`);
        continue;
      }
      const bytes = offsetRaw
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1);
      if (bytes.length === 0) continue;
      const brk = attr(ch, 'DMXBreak') ?? '1';
      raws.push({
        attribute,
        node: ch,
        bytes,
        geometry: attr(ch, 'Geometry') ?? modeRoot?.name ?? '',
        dmxBreak: brk.toLowerCase() === 'overwrite' ? 'overwrite' : Number(brk) || 1,
      });
    }

    // placements -> cells
    interface Placement {
      cell?: number;
      breakOffset: number;
    }
    const cells: CellDef[] = [];
    const cellOfRef = new Map<Geo, number>();
    const cellOfBeam = new Map<string, number>();
    const rootOwner = modeRoot?.name;

    const usedRefTargets = new Set(
      raws.filter((r) => ownerOf.get(r.geometry) !== rootOwner).map((r) => ownerOf.get(r.geometry)),
    );
    const usedRefs = refs.filter(
      (r) => r.geo.target !== undefined && usedRefTargets.has(r.geo.target),
    );
    if (usedRefs.length > 0) {
      usedRefs.forEach((r, i) => {
        cellOfRef.set(r.geo, i);
        cells.push({
          index: i,
          name: truncate(r.geo.name, 200),
          offset: {
            x: round(r.position[0], 5),
            y: round(r.position[1], 5),
            z: round(r.position[2], 5),
          },
        });
      });
    } else {
      const beamNames = [...new Set(raws.map((r) => r.geometry))].filter(
        (g) => geoByName.get(g)?.geo.type === 'Beam',
      );
      if (beamNames.length > 1) {
        beamNames.forEach((g, i) => {
          cellOfBeam.set(g, i);
          const entry = geoByName.get(g);
          const pos = entry?.position ?? [0, 0, 0];
          cells.push({
            index: i,
            name: truncate(g, 200),
            offset: { x: round(pos[0], 5), y: round(pos[1], 5), z: round(pos[2], 5) },
          });
        });
      }
    }

    const placementsFor = (r: Raw): Placement[] => {
      const owner = ownerOf.get(r.geometry);
      if (
        owner === undefined ||
        owner === rootOwner ||
        usedRefs.length === 0 ||
        !usedRefTargets.has(owner)
      ) {
        const cell = cellOfBeam.get(r.geometry);
        const brk = r.dmxBreak === 'overwrite' ? 1 : r.dmxBreak;
        if (brk !== 1) {
          warnings.add(
            `mode "${modeName}": channel ${r.attribute} uses DMX break ${brk}, which is not supported; skipped`,
          );
          return [];
        }
        return [{ breakOffset: 1, ...(cell !== undefined ? { cell } : {}) }];
      }
      const out: Placement[] = [];
      for (const ref of usedRefs) {
        if (ref.geo.target !== owner) continue;
        const brk = r.dmxBreak === 'overwrite' ? ([...ref.geo.breaks.keys()][0] ?? 1) : r.dmxBreak;
        const offset = ref.geo.breaks.get(brk) ?? ref.geo.breaks.get(1) ?? 1;
        out.push({ cell: cellOfRef.get(ref.geo) ?? 0, breakOffset: offset });
      }
      return out;
    };

    interface Pending {
      offset: number; // zero-based
      resolution: 8 | 16 | 24;
      attribute: string;
      cell?: number;
      raw: Raw;
      fineOf?: string;
    }
    const pending: Pending[] = [];
    let footprint = 0;
    for (const r of raws) {
      let attribute = r.attribute;
      if (attribute !== 'NoFeature' && !isStandardGdtfAttribute(attribute)) {
        const custom = customAttribute(attribute);
        warnings.add(
          `non-standard GDTF attribute "${attribute}" mapped to custom attribute ${custom} (Control category)`,
        );
        attribute = custom;
      }
      for (const p of placementsFor(r)) {
        const base = p.breakOffset - 1;
        const abs = r.bytes.map((b) => b - 1 + base);
        const consecutive = abs.every((v, i) => i === 0 || v === (abs[i - 1] ?? 0) + 1);
        let usable = abs;
        if (!consecutive) {
          warnings.add(
            `mode "${modeName}": channel ${attribute} has non-consecutive DMX offsets ${r.bytes.join(',')}; only the coarse byte is kept as 8-bit`,
          );
          usable = [abs[0] ?? 0];
        } else if (abs.length > 3) {
          warnings.add(
            `mode "${modeName}": channel ${attribute} is ${abs.length}-bit; the least significant byte(s) are not represented`,
          );
          usable = abs.slice(0, 3);
        }
        const start = usable[0] ?? 0;
        const end = Math.max(...abs) + 1;
        footprint = Math.max(footprint, end);
        const entry: Pending = {
          offset: start,
          resolution: usable.length >= 3 ? 24 : usable.length === 2 ? 16 : 8,
          attribute,
          raw: r,
        };
        if (p.cell !== undefined) entry.cell = p.cell;
        pending.push(entry);
      }
    }
    if (pending.length === 0) {
      warnings.add(`mode "${modeName}" has no DMX channels; skipped`);
      return;
    }
    if (footprint > 512) {
      warnings.add(`mode "${modeName}" needs ${footprint} DMX addresses (> 512); skipped`);
      return;
    }

    // unique attributes per cell
    const renamed: string[] = [];
    const groups = new Map<string, Pending[]>();
    for (const p of pending) {
      if (p.attribute === 'NoFeature') continue;
      const g = `${p.cell ?? ''}`;
      groups.set(g, [...(groups.get(g) ?? []), p]);
    }
    for (const group of groups.values()) {
      const used = new Set<string>();
      for (const p of [...group].sort((a, b) => a.offset - b.offset)) {
        const bumped = bumpAttribute(p.attribute, used);
        if (bumped !== p.attribute) {
          renamed.push(`${p.attribute} -> ${bumped}`);
          p.attribute = bumped;
        }
        used.add(p.attribute);
      }
    }
    if (renamed.length > 0) {
      warnings.add(
        `mode "${modeName}": ${renamed.length} duplicate attribute(s) renamed: ${renamed.slice(0, 6).join(', ')}${renamed.length > 6 ? ', ...' : ''}`,
      );
    }

    const channels: ChannelDef[] = pending
      .sort((a, b) => a.offset - b.offset)
      .map((p) => {
        const bytes = p.resolution / 8;
        const top = maxDmx(bytes);
        const def: ChannelDef = {
          offset: p.offset,
          attribute: p.attribute,
          resolution: p.resolution,
          default: 0,
        };
        if (p.cell !== undefined) def.cell = p.cell;
        const firstLogical = children(p.raw.node, 'LogicalChannel')[0];
        const master = attr(firstLogical, 'Master');
        if (master === 'Grand' || master === 'Group') def.precedence = 'HTP';
        const label = channelLabel(p.raw.node, p.raw.attribute);
        if (label) def.name = label;

        // collect channel functions across logical channels
        const fns: FunctionInfo[] = [];
        const ignored: string[] = [];
        for (const lc of children(p.raw.node, 'LogicalChannel')) {
          const lcAttr = attr(lc, 'Attribute') ?? p.raw.attribute;
          children(lc, 'ChannelFunction').forEach((cf, i) => {
            const fnName = cleanText(attr(cf, 'Name') ?? '');
            if (attr(cf, 'ModeMaster')) {
              ignored.push(fnName || `${lcAttr} ${i + 1}`);
              return;
            }
            const from = parseGdtfDmx(attr(cf, 'DMXFrom') ?? '0/1', bytes) ?? 0;
            const fnAttr = attr(cf, 'Attribute') ?? lcAttr;
            const fn: FunctionInfo = {
              name: fnName || cleanText(attr(cf, 'OriginalAttribute') ?? '') || `${fnAttr}`,
              attribute: fnAttr === 'NoFeature' ? lcAttr : fnAttr,
              from,
              to: top,
              sets: [],
            };
            const pf = numAttr(cf, 'PhysicalFrom');
            const pt = numAttr(cf, 'PhysicalTo');
            if (pf !== undefined) fn.physicalFrom = pf;
            if (pt !== undefined) fn.physicalTo = pt;
            const wheel = attr(cf, 'Wheel');
            if (wheel) fn.wheel = wheel;
            const emitter = attr(cf, 'Emitter');
            if (emitter) fn.emitter = emitter;
            const def2 = parseGdtfDmx(attr(cf, 'Default'), bytes);
            if (def2 !== undefined) fn.defaultValue = def2;
            const sets = children(cf, 'ChannelSet');
            sets.forEach((cs) => {
              const sFrom = parseGdtfDmx(attr(cs, 'DMXFrom') ?? '0/1', bytes) ?? 0;
              const set: FunctionInfo['sets'][number] = {
                from: sFrom,
                to: fn.to,
                name: cleanText(attr(cs, 'Name') ?? ''),
              };
              const spf = numAttr(cs, 'PhysicalFrom');
              const spt = numAttr(cs, 'PhysicalTo');
              if (spf !== undefined) set.physicalFrom = spf;
              if (spt !== undefined) set.physicalTo = spt;
              const idx = numAttr(cs, 'WheelSlotIndex');
              if (idx !== undefined && idx >= 1) set.slot = idx - 1;
              fn.sets.push(set);
            });
            fns.push(fn);
          });
        }
        if (ignored.length > 0) {
          warnings.add(
            `mode "${modeName}": mode-dependent function(s) ignored on ${p.attribute}: ${ignored.slice(0, 4).join(', ')}`,
          );
        }
        fns.sort((a, b) => a.from - b.from);
        fns.forEach((fn, i) => {
          const next = fns.slice(i + 1).find((f) => f.from > fn.from);
          fn.to = next ? next.from - 1 : top;
          fn.sets.sort((a, b) => a.from - b.from);
          fn.sets.forEach((s, si) => {
            const nextSet = fn.sets.slice(si + 1).find((x) => x.from > s.from);
            s.from = Math.max(s.from, fn.from);
            s.to = nextSet ? Math.min(fn.to, nextSet.from - 1) : fn.to;
          });
        });

        // defaults
        const legacyDefault = parseGdtfDmx(attr(p.raw.node, 'Default'), bytes);
        const initial = attr(p.raw.node, 'InitialFunction');
        const initFn = (initial ? fns.find((f) => initial.endsWith(f.name)) : undefined) ?? fns[0];
        const dmxDefault = legacyDefault ?? initFn?.defaultValue ?? 0;
        def.default = clamp(dmxDefault / top, 0, 1);
        const hl = parseGdtfDmx(attr(p.raw.node, 'Highlight'), bytes);
        if (hl !== undefined) def.highlight = clamp(hl / top, 0, 1);

        // capabilities
        const caps: Capability[] = [];
        const usedIds = new Set<string>();
        const unit = attrUnit.get(p.raw.attribute);
        const push = (
          fn: FunctionInfo,
          from: number,
          to: number,
          label: string,
          pFrom: number | undefined,
          pTo: number | undefined,
          slot: number | undefined,
        ): void => {
          const nm = truncate(label || fn.name, 200);
          let id = slugify(nm, 60, 'cap');
          if (usedIds.has(id)) {
            let n = 2;
            while (usedIds.has(`${id}-${n}`)) n++;
            id = `${id}-${n}`;
          }
          usedIds.add(id);
          const wheel = fn.wheel && wheelDrafts.has(fn.wheel) ? fn.wheel : undefined;
          if (wheel) usedWheelNames.add(wheel);
          const cap: Capability = {
            id,
            name: nm,
            kind: capabilityKind(fn.attribute, nm, wheel !== undefined && slot !== undefined),
            dmxFrom: from,
            dmxTo: Math.max(from, to),
          };
          const fnUnit = attrUnit.get(fn.attribute) ?? unit;
          if (
            pFrom !== undefined &&
            pTo !== undefined &&
            fnUnit &&
            cap.kind !== 'open' &&
            cap.kind !== 'closed' &&
            cap.kind !== 'slot'
          ) {
            cap.physicalFrom = pFrom;
            cap.physicalTo = pTo;
            cap.physicalUnit = fnUnit;
          }
          if (wheel) {
            cap.wheelId = `wheel:${wheel}`; // resolved to the final wheel id below
            if (slot !== undefined) cap.slotIndex = slot;
          }
          caps.push(cap);
        };
        for (const fn of fns) {
          if (fn.emitter && !emitterAttribute.has(fn.emitter))
            emitterAttribute.set(fn.emitter, p.attribute);
          if (
            /^Pan$/.test(fn.attribute) &&
            fn.physicalFrom !== undefined &&
            fn.physicalTo !== undefined
          ) {
            physicalRanges.pan = Math.max(
              physicalRanges.pan,
              Math.abs(fn.physicalTo - fn.physicalFrom),
            );
          }
          if (
            /^Tilt$/.test(fn.attribute) &&
            fn.physicalFrom !== undefined &&
            fn.physicalTo !== undefined
          ) {
            physicalRanges.tilt = Math.max(
              physicalRanges.tilt,
              Math.abs(fn.physicalTo - fn.physicalFrom),
            );
          }
          if (
            /^Zoom$/.test(fn.attribute) &&
            fn.physicalFrom !== undefined &&
            fn.physicalTo !== undefined
          ) {
            const lo = Math.min(fn.physicalFrom, fn.physicalTo);
            const hi = Math.max(fn.physicalFrom, fn.physicalTo);
            const z = physicalRanges.zoom;
            physicalRanges.zoom = z ? [Math.min(z[0], lo), Math.max(z[1], hi)] : [lo, hi];
          }
          if (fn.sets.length === 0) {
            push(fn, fn.from, fn.to, fn.name, fn.physicalFrom, fn.physicalTo, undefined);
          } else {
            // a function range not covered by its first set still belongs to the function
            const first = fn.sets[0];
            if (first && first.from > fn.from)
              push(fn, fn.from, first.from - 1, fn.name, fn.physicalFrom, fn.physicalTo, undefined);
            for (const s of fn.sets) {
              // GDTF: a set without its own physical range takes the slice of the function's range
              const span = fn.to - fn.from;
              const lerp = (dmx: number): number | undefined =>
                fn.physicalFrom === undefined || fn.physicalTo === undefined
                  ? undefined
                  : span <= 0
                    ? fn.physicalFrom
                    : fn.physicalFrom +
                      ((dmx - fn.from) / span) * (fn.physicalTo - fn.physicalFrom);
              const own = s.physicalFrom !== undefined && s.physicalTo !== undefined;
              const pFrom = own ? s.physicalFrom : lerp(s.from);
              const pTo = own ? s.physicalTo : lerp(s.to);
              push(
                fn,
                s.from,
                s.to,
                s.name || fn.name,
                pFrom === undefined ? undefined : round(pFrom, 4),
                pTo === undefined ? undefined : round(pTo, 4),
                s.slot,
              );
            }
          }
        }
        const only = fns.length === 1 ? fns[0] : undefined;
        const hasUsefulPhysical =
          only?.physicalFrom !== undefined &&
          only.physicalTo !== undefined &&
          attrUnit.has(only.attribute) &&
          !(only.physicalFrom === 0 && only.physicalTo === 1);
        const trivial =
          only !== undefined && only.sets.length === 0 && !only.wheel && !hasUsefulPhysical;
        if (caps.length > 0 && !trivial) def.capabilities = caps;
        return def;
      });

    const mode: FixtureMode = {
      id: ids.mode(modeIndex, modeName),
      name: truncate(modeName, 200),
      footprint: Math.max(1, footprint),
      channels,
    };
    if (cells.length > 0) mode.cells = cells;
    modes.push(mode);
  });
  if (modes.length === 0) throw new ImportError('GDTF file has no usable DMX modes');

  // wheels: final ids + kinds
  const wheels: Wheel[] = [];
  const wheelIdOf = new Map<string, string>();
  const usedWheelIds = new Set<string>();
  for (const [wName, draft] of wheelDrafts) {
    if (!usedWheelNames.has(wName)) continue;
    let kind = draft.kind;
    if (!kind) {
      // find an attribute that uses this wheel
      for (const mode of modes) {
        for (const c of mode.channels) {
          for (const cap of c.capabilities ?? []) {
            if (cap.wheelId === `wheel:${wName}`) kind ??= wheelKindFromAttribute(c.attribute);
          }
        }
      }
    }
    kind ??= draft.hasFacets
      ? 'other'
      : draft.hasColor
        ? 'color'
        : draft.hasMedia
          ? 'gobo'
          : 'other';
    let id = slugify(wName, 60, 'wheel');
    if (usedWheelIds.has(id)) {
      let n = 2;
      while (usedWheelIds.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    usedWheelIds.add(id);
    wheelIdOf.set(`wheel:${wName}`, id);
    // color swatches only make sense on color wheels
    const slots = draft.slots.map((s) => {
      if (kind === 'color') return s;
      const { color: _color, ...rest } = s;
      return rest;
    });
    wheels.push({ id, name: truncate(wName, 200), kind, slots });
  }
  for (const mode of modes) {
    for (const c of mode.channels) {
      for (const cap of c.capabilities ?? []) {
        if (cap.wheelId) {
          const id = wheelIdOf.get(cap.wheelId);
          if (id) cap.wheelId = id;
          else delete cap.wheelId;
        }
      }
    }
  }

  const profile: FixtureProfile = {
    id: ids.profile(),
    manufacturer: truncate(manufacturer, 200),
    model: truncate(model, 200),
    shortName: truncate(cleanText(attr(ft, 'ShortName') ?? '') || model, 32),
    revision: '1',
    source: 'gdtf',
    modes,
  };
  const ftId = attr(ft, 'FixtureTypeID');
  if (ftId) profile.sourceRef = ftId.slice(0, 200);
  const revisions = children(child(ft, 'Revisions'), 'Revision');
  const lastRevision = revisions[revisions.length - 1];
  const revDate = attr(lastRevision, 'Date');
  if (revDate) profile.revision = truncate(revDate, 64);

  // RDM
  const rdm = child(child(ft, 'Protocols'), 'FTRDM');
  const rdmMan = parseInt(attr(rdm, 'ManufacturerID') ?? '', 16);
  const rdmModel = parseInt(attr(rdm, 'DeviceModelID') ?? '', 16);
  if (
    Number.isInteger(rdmMan) &&
    Number.isInteger(rdmModel) &&
    rdmMan >= 0 &&
    rdmMan <= 0xffff &&
    rdmModel >= 0 &&
    rdmModel <= 0xffff
  ) {
    profile.rdm = { manufacturerId: rdmMan, modelId: rdmModel };
  } else if (rdm) {
    warnings.add('FTRDM ids are not valid 16-bit hex values; RDM data dropped');
  }

  // physical
  const phys: NonNullable<FixtureProfile['physical']> = {};
  const props = child(physical, 'Properties');
  const weight =
    numAttr(child(props, 'Weight'), 'Value') ?? numAttr(child(physical, 'Weight'), 'Value');
  if (weight && weight > 0) phys.weightKg = weight;
  const propPower = children(props, 'PowerConsumption')
    .map((n) => numAttr(n, 'Value'))
    .filter((v): v is number => v !== undefined && v > 0);
  const beamPower = beams
    .map((b) => numAttr(b.node, 'PowerConsumption'))
    .filter((v): v is number => v !== undefined && v > 0);
  const power =
    propPower.length > 0 ? Math.max(...propPower) : beamPower.reduce((a, b) => a + b, 0);
  if (power > 0) phys.powerW = power;
  if (physicalRanges.pan > 0) phys.panRangeDeg = round(physicalRanges.pan);
  if (physicalRanges.tilt > 0) phys.tiltRangeDeg = round(physicalRanges.tilt);
  const zoom = physicalRanges.zoom;
  if (zoom && zoom[0] > 0 && zoom[1] > 0) phys.beamAngleDeg = [zoom[0], zoom[1]];
  else {
    const angles = beams
      .map((b) => numAttr(b.node, 'BeamAngle'))
      .filter((v): v is number => v !== undefined && v > 0);
    if (angles.length > 0) phys.beamAngleDeg = [Math.min(...angles), Math.max(...angles)];
  }
  if (Object.keys(phys).length > 0) profile.physical = phys;

  // emitters
  const emitters: Emitter[] = [];
  for (const e of emitterNodes) {
    const eName = attr(e, 'Name');
    if (!eName) continue;
    const em: Emitter = { name: truncate(eName, 200) };
    const cie = parseCie(attr(e, 'Color'));
    if (cie) {
      em.cie = { x: clamp(round(cie.x, 4), 0, 1), y: clamp(round(cie.y, 4), 0, 1) };
      em.color = cieToHex(cie.x, cie.y);
    }
    const a = emitterAttribute.get(eName);
    if (a) em.attribute = a;
    emitters.push(em);
  }
  if (emitters.length > 0) profile.emitters = emitters;
  if (wheels.length > 0) profile.wheels = wheels;

  const checked = fixtureProfileSchema.safeParse(profile);
  if (!checked.success) {
    throw new ImportError(`converted profile is invalid: ${formatIssues(checked.error)}`);
  }
  const resources: GdtfResources = {
    wheelImages: [...wheelImages].filter(
      (f) => archive.files.length === 0 || archive.files.includes(f),
    ),
    models: archive.files.filter((f) => /^models\//.test(f)),
  };
  const thumb = attr(ft, 'Thumbnail');
  if (thumb) resources.thumbnail = thumb;
  const stored: NonNullable<FixtureProfile['resources']> = {};
  if (resources.thumbnail) stored.thumbnail = resources.thumbnail;
  if (resources.models.length > 0) stored.models = resources.models;
  if (resources.wheelImages.length > 0) stored.images = resources.wheelImages;
  const profileOut =
    Object.keys(stored).length > 0 ? { ...checked.data, resources: stored } : checked.data;
  return { profile: profileOut, warnings: warnings.list, categories: [], resources };
}

/** Convert a `.gdtf` archive (zip bytes). */
export function importGdtf(zip: Uint8Array, options: GdtfImportOptions = {}): GdtfImportResult {
  let files: Record<string, Uint8Array>;
  let descriptionBytes: number | undefined;
  try {
    let imageCount = 0;
    let imageBytes = 0;
    files = unzipSync(zip, {
      // description.xml is read; wheel images (small PNG/SVG files) are kept for the 3D view;
      // everything else (models, thumbnails) is just listed by name.
      filter: (f) => {
        if (f.name === 'description.xml') {
          // An archive can list the same name many times: only the first one is unpacked.
          if (descriptionBytes !== undefined) return false;
          descriptionBytes = f.originalSize;
          return f.originalSize <= MAX_GDTF_DESCRIPTION_BYTES;
        }
        if (!IMAGE_FILE.test(f.name) || f.originalSize === 0) return false;
        if (f.originalSize > MAX_GDTF_IMAGE_BYTES) return false;
        if (
          imageCount >= MAX_GDTF_IMAGES ||
          imageBytes + f.originalSize > MAX_GDTF_IMAGE_TOTAL_BYTES
        ) {
          return false;
        }
        imageCount += 1;
        imageBytes += f.originalSize;
        return true;
      },
    });
  } catch {
    throw new ImportError('not a valid GDTF (zip) file');
  }
  if (descriptionBytes !== undefined && descriptionBytes > MAX_GDTF_DESCRIPTION_BYTES) {
    throw new ImportError('description.xml is too large');
  }
  const description = files['description.xml'];
  if (!description) throw new ImportError('GDTF archive has no description.xml');
  // names only: unzip once more with a filter that rejects every file's data but keeps the listing
  const names: string[] = [];
  try {
    unzipSync(zip, {
      filter: (f) => {
        names.push(f.name);
        return false;
      },
    });
  } catch {
    // listing is best effort
  }
  const imageFiles: Record<string, Uint8Array> = {};
  for (const [name, bytes] of Object.entries(files)) {
    if (name !== 'description.xml') imageFiles[name] = bytes;
  }
  const result = importGdtfXml(strFromU8(description), options, {
    files: names,
    images: new Set(Object.keys(imageFiles)),
  });
  if (Object.keys(imageFiles).length > 0) result.resources.imageFiles = imageFiles;
  return result;
}
