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
import { z } from 'zod';
import {
  COLOR_COMPONENTS,
  FUNCTION_ATTRIBUTE,
  bumpAttribute,
  colorAttribute,
  colorKey,
  customAttribute,
  indexedAttribute,
} from '../attribute-map.js';
import { IdSource } from '../ids.js';
import { formatIssues } from '../native.js';
import { ImportError } from '../types.js';
import type { ImportOptions, ImportResult } from '../types.js';
import {
  WarningSink,
  asText,
  cleanText,
  isRecord,
  maxDmx,
  normalizeHex,
  round,
  slugify,
  toNumber,
  truncate,
} from '../util.js';
import type { UnknownRecord } from '../util.js';
import {
  capabilityWheelName,
  convertCapability,
  isPlainSingleCapability,
} from './ofl-capabilities.js';
import { parseDmxValue, readRange } from './ofl-entities.js';
import { buildMatrix, orderedPixelKeys } from './ofl-matrix.js';
import type { OflMatrix } from './ofl-matrix.js';

export interface OflImportOptions extends ImportOptions {
  /** Directory name of the manufacturer in the OFL repository, e.g. `chauvet-dj`. */
  manufacturerKey: string;
  /** Fixture file name without extension, e.g. `rogue-r2-wash`. */
  fixtureKey: string;
  /** Display name from `manufacturers.json` (defaults to the key). */
  manufacturerName?: string;
  /** RDM manufacturer id from `manufacturers.json`. */
  manufacturerRdmId?: number;
}

const oflFixtureSchema = z.looseObject({
  name: z.string().min(1),
  shortName: z.string().optional(),
  categories: z.array(z.string()).optional(),
  rdm: z.looseObject({ modelId: z.number().int().min(0).max(0xffff) }).optional(),
  physical: z.record(z.string(), z.unknown()).optional(),
  matrix: z.unknown().optional(),
  wheels: z.record(z.string(), z.unknown()).optional(),
  availableChannels: z.record(z.string(), z.unknown()).optional(),
  templateChannels: z.record(z.string(), z.unknown()).optional(),
  modes: z
    .array(
      z.looseObject({
        name: z.string().min(1),
        channels: z.array(z.unknown()),
        physical: z.unknown().optional(),
      }),
    )
    .min(1),
});

/** A resolved OFL channel (template channels are expanded per pixel). */
interface Spec {
  key: string;
  name: string;
  json: UnknownRecord;
  pixelKey?: string;
  fine: string[];
  valueBytes: number;
  caps: UnknownRecord[];
  defaultRaw: number;
  highlightRaw?: number;
}

type Entry =
  | { kind: 'coarse'; spec: Spec }
  | { kind: 'fine'; spec: Spec; level: number }
  | { kind: 'switching'; alias: string; controller: Spec };

interface Slot {
  spec: Spec;
  level: number;
}

const RESOLUTION_BYTES: Record<string, number> = { '8bit': 1, '16bit': 2, '24bit': 3 };

function resolveTemplate(json: unknown, pixelKey: string): UnknownRecord {
  const text = JSON.stringify(json).split('$pixelKey').join(JSON.stringify(pixelKey).slice(1, -1));
  return JSON.parse(text) as UnknownRecord;
}

function resolveKey(key: string, pixelKey: string): string {
  return key.split('$pixelKey').join(pixelKey);
}

function makeSpec(key: string, json: UnknownRecord, pixelKey?: string): Spec {
  const fine = Array.isArray(json.fineChannelAliases)
    ? json.fineChannelAliases.filter((a): a is string => typeof a === 'string')
    : [];
  const explicit =
    typeof json.dmxValueResolution === 'string'
      ? RESOLUTION_BYTES[json.dmxValueResolution]
      : undefined;
  const valueBytes = explicit ?? 1 + fine.length;
  const top = maxDmx(valueBytes);
  let caps: UnknownRecord[] = [];
  if (isRecord(json.capability)) {
    caps = [{ ...json.capability, dmxRange: [0, top] }];
  } else if (Array.isArray(json.capabilities)) {
    caps = json.capabilities.filter(isRecord);
  }
  const spec: Spec = {
    key,
    name: typeof json.name === 'string' && json.name.trim() ? cleanText(json.name) : key,
    json,
    fine,
    valueBytes,
    caps,
    defaultRaw: parseDmxValue(json.defaultValue, top) ?? 0,
  };
  const highlight = parseDmxValue(json.highlightValue, top);
  if (highlight !== undefined) spec.highlightRaw = highlight;
  if (pixelKey !== undefined) spec.pixelKey = pixelKey;
  return spec;
}

interface WheelInfo {
  wheel: Wheel;
  /** Semantic family used to name attributes. */
  family: 'color' | 'gobo' | 'animation' | 'prism' | 'frost' | 'iris' | 'other';
  /** 1-based index among wheels of the same family. */
  index: number;
}

function buildWheels(
  wheelsJson: Record<string, unknown> | undefined,
  warnings: WarningSink,
): Map<string, WheelInfo> {
  const out = new Map<string, WheelInfo>();
  if (!wheelsJson) return out;
  const counters: Record<string, number> = {};
  const usedIds = new Set<string>();
  for (const [name, def] of Object.entries(wheelsJson)) {
    if (!isRecord(def) || !Array.isArray(def.slots)) continue;
    const types = new Set<string>();
    const slots: WheelSlot[] = [];
    for (const raw of def.slots) {
      if (!isRecord(raw)) continue;
      const type = typeof raw.type === 'string' ? raw.type : 'Open';
      types.add(type);
      const slotName =
        typeof raw.name === 'string' && raw.name.trim() ? cleanText(raw.name) : undefined;
      const slot: WheelSlot = { name: 'Slot' };
      switch (type) {
        case 'Open':
          slot.name = 'Open';
          break;
        case 'Closed':
          slot.name = 'Closed';
          break;
        case 'Color': {
          const colors = Array.isArray(raw.colors)
            ? raw.colors.filter((c): c is string => typeof c === 'string')
            : [];
          slot.name = slotName ?? (colors.length > 0 ? colors.join('/') : 'Color');
          const hex = normalizeHex(colors[0]);
          if (hex) slot.color = hex;
          if (colors.length > 1) {
            warnings.add(
              `wheel "${name}": slot "${slot.name}" has ${colors.length} colors; only the first is kept as its swatch`,
            );
          }
          break;
        }
        case 'Gobo': {
          const resource = typeof raw.resource === 'string' ? raw.resource : undefined;
          const fromResource = resource?.split('/').pop()?.replace(/[-_]+/g, ' ');
          slot.name = slotName ?? fromResource ?? 'Gobo';
          if (resource) slot.mediaRef = resource;
          break;
        }
        case 'Prism':
          slot.name =
            slotName ?? (typeof raw.facets === 'number' ? `${raw.facets}-facet prism` : 'Prism');
          break;
        case 'Iris':
          slot.name = `Iris ${typeof raw.openPercent === 'string' ? raw.openPercent : ''}`.trim();
          break;
        case 'Frost':
          slot.name =
            `Frost ${typeof raw.frostIntensity === 'string' ? raw.frostIntensity : ''}`.trim();
          break;
        case 'AnimationGoboStart':
          slot.name = slotName ?? 'Animation gobo';
          break;
        case 'AnimationGoboEnd':
          slot.name = 'Animation gobo (end)';
          break;
        default:
          slot.name = slotName ?? type;
          warnings.add(`wheel "${name}": unknown slot type "${type}"`);
      }
      slot.name = truncate(slot.name, 200);
      slots.push(slot);
    }
    if (slots.length === 0) continue;
    // Unnamed gobos are all called "Gobo": number them so slots stay distinguishable.
    const nameCounts = new Map<string, number>();
    for (const sl of slots) nameCounts.set(sl.name, (nameCounts.get(sl.name) ?? 0) + 1);
    slots.forEach((sl, i) => {
      if ((nameCounts.get(sl.name) ?? 0) > 1 && sl.name === 'Gobo') sl.name = `Gobo ${i}`;
    });
    let family: WheelInfo['family'] = 'other';
    let kind: Wheel['kind'] = 'other';
    if (types.has('Color')) {
      family = 'color';
      kind = 'color';
    } else if (types.has('Gobo')) {
      family = 'gobo';
      kind = 'gobo';
    } else if (types.has('AnimationGoboStart')) {
      family = 'animation';
      kind = 'animation';
    } else if (types.has('Prism')) family = 'prism';
    else if (types.has('Frost')) family = 'frost';
    else if (types.has('Iris')) family = 'iris';
    counters[family] = (counters[family] ?? 0) + 1;
    let id = slugify(name, 60, 'wheel');
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    usedIds.add(id);
    out.set(name, {
      wheel: { id, name: truncate(name, 200), kind, slots },
      family,
      index: counters[family] ?? 1,
    });
  }
  return out;
}

class Converter {
  readonly warnings = new WarningSink();
  readonly registry = new Map<string, Entry>();
  readonly specs: Spec[] = [];
  readonly wheels: Map<string, WheelInfo>;
  readonly matrix: OflMatrix | undefined;
  readonly subtractiveColors: boolean;
  private readonly attrCache = new Map<string, string>();
  private fallbackType: string | undefined;
  readonly fixture: z.infer<typeof oflFixtureSchema>;

  constructor(fixture: z.infer<typeof oflFixtureSchema>) {
    this.fixture = fixture;
    this.matrix = fixture.matrix === undefined ? undefined : buildMatrix(fixture.matrix);
    this.wheels = buildWheels(fixture.wheels, this.warnings);
    this.registerChannels();
    this.subtractiveColors = !this.specs.some((s) =>
      s.caps.some(
        (c) =>
          c.type === 'ColorIntensity' &&
          ['red', 'green', 'blue'].includes(colorKey(asText(c.color)) ?? ''),
      ),
    );
  }

  private register(key: string, json: UnknownRecord, pixelKey?: string): void {
    const spec = makeSpec(key, json, pixelKey);
    this.specs.push(spec);
    this.registry.set(key, { kind: 'coarse', spec });
    spec.fine.forEach((alias, i) => this.registry.set(alias, { kind: 'fine', spec, level: i + 1 }));
    for (const cap of spec.caps) {
      if (!isRecord(cap.switchChannels)) continue;
      for (const alias of Object.keys(cap.switchChannels)) {
        this.registry.set(alias, { kind: 'switching', alias, controller: spec });
      }
    }
  }

  private registerChannels(): void {
    const { availableChannels, templateChannels } = this.fixture;
    for (const [key, json] of Object.entries(availableChannels ?? {})) {
      if (isRecord(json)) this.register(key, json);
    }
    if (templateChannels && this.matrix) {
      const pixelKeys = [...this.matrix.pixels.map((p) => p.key), ...this.matrix.groups.keys()];
      for (const [templateKey, json] of Object.entries(templateChannels)) {
        if (!isRecord(json)) continue;
        for (const pixelKey of pixelKeys) {
          const key = resolveKey(templateKey, pixelKey);
          if (this.registry.has(key)) continue; // overridden by an available channel
          this.register(key, resolveTemplate(json, pixelKey), pixelKey);
        }
      }
    }
  }

  // ---- attribute classification -------------------------------------------------------

  wheelFor(cap: UnknownRecord, spec: Spec): WheelInfo | undefined {
    return this.wheels.get(capabilityWheelName(cap, spec.name));
  }

  /** Pick the dominant capability type (by DMX coverage) and map it to an attribute. */
  attributeFor(spec: Spec): string {
    const cached = this.attrCache.get(spec.key);
    if (cached) return cached;
    this.fallbackType = undefined;
    let attribute = this.classify(spec);
    const fallbackType = this.fallbackType as string | undefined;
    attribute = this.refineByName(attribute, spec);
    if (fallbackType !== undefined && attribute.startsWith('Control_')) {
      this.warnings.add(
        `channel "${spec.name}" (${fallbackType}) has no GDTF equivalent; mapped to ${attribute}`,
      );
    }
    this.attrCache.set(spec.key, attribute);
    return attribute;
  }

  /**
   * OFL capability types are coarse (many HSI / curve / reset channels are `Generic` or
   * `Intensity`); a few unambiguous channel names refine the attribute.
   */
  private refineByName(attribute: string, spec: Spec): string {
    const name = spec.name;
    const generic = attribute === FUNCTION_ATTRIBUTE.intensity || attribute.startsWith('Control_');
    if (/\bsaturation\b/i.test(name) && generic) return FUNCTION_ATTRIBUTE.saturation;
    if (/\bhue\b/i.test(name) && generic) return FUNCTION_ATTRIBUTE.hue;
    if (!attribute.startsWith('Control_')) return attribute;
    if (/dimmer curve|^curve$/i.test(name)) return 'DimmerCurve';
    if (/reset/i.test(name)) return FUNCTION_ATTRIBUTE.reset;
    if (/\blamp\b/i.test(name)) return FUNCTION_ATTRIBUTE.lamp;
    if (/^tint$|green.?magenta/i.test(name)) return 'Tint';
    if (/\bfan\b/i.test(name)) return FUNCTION_ATTRIBUTE.fan;
    if (attribute === 'Control_Control') return 'Control1';
    return attribute;
  }

  private classify(spec: Spec): string {
    const weight = new Map<string, { w: number; cap: UnknownRecord; order: number }>();
    spec.caps.forEach((cap, i) => {
      const type = typeof cap.type === 'string' ? cap.type : 'Generic';
      const range = Array.isArray(cap.dmxRange) ? (cap.dmxRange as number[]) : [0, 0];
      const w = (range[1] ?? 0) - (range[0] ?? 0) + 1;
      const cur = weight.get(type);
      if (cur) cur.w += w;
      else weight.set(type, { w, cap, order: i });
    });
    let best: { type: string; cap: UnknownRecord } | undefined;
    let bestW = -1;
    const entries = [...weight.entries()].sort((a, b) => a[1].order - b[1].order);
    for (const [type, v] of entries) {
      const w = type === 'NoFunction' ? 0 : v.w;
      if (w > bestW) {
        bestW = w;
        best = { type, cap: v.cap };
      }
    }
    // Selecting a wheel slot is the defining function of a wheel channel, even when a
    // rotation range covers more DMX values.
    const slotCap = weight.get('WheelSlot');
    if (slotCap) best = { type: 'WheelSlot', cap: slotCap.cap };
    if (!best) return customAttribute(spec.name);
    const { type, cap } = best;
    const F = FUNCTION_ATTRIBUTE;
    const fallback = (): string => {
      this.fallbackType = type;
      return customAttribute(spec.name);
    };
    switch (type) {
      case 'Intensity':
        return F.intensity;
      case 'ColorIntensity': {
        const key = colorKey(asText(cap.color));
        const attr = key ? colorAttribute(key, this.subtractiveColors) : undefined;
        return attr ?? fallback();
      }
      case 'ColorPreset':
        return F.colorMacro;
      case 'ColorTemperature':
        return F.colorTemperature;
      case 'Pan':
        return F.pan;
      case 'Tilt':
        return F.tilt;
      case 'PanContinuous':
        return F.panRotate;
      case 'TiltContinuous':
        return F.tiltRotate;
      case 'PanTiltSpeed':
        return F.panTiltSpeed;
      case 'ShutterStrobe': {
        const strobing = spec.caps.some(
          (c) =>
            c.type === 'ShutterStrobe' &&
            c.shutterEffect !== 'Open' &&
            c.shutterEffect !== 'Closed',
        );
        return strobing ? F.strobe : F.shutter;
      }
      case 'StrobeSpeed':
        return F.strobeRate;
      case 'StrobeDuration':
        return F.strobeDuration;
      case 'WheelSlot':
      case 'WheelRotation':
      case 'WheelSlotRotation':
      case 'WheelShake':
        return this.wheelAttribute(type, cap, spec) ?? fallback();
      case 'Effect':
        return F.effect;
      case 'EffectSpeed':
        return F.effectRate;
      case 'EffectDuration':
        return F.effectFade;
      case 'EffectParameter':
        return F.effectAdjust;
      case 'BeamAngle':
      case 'Zoom':
        return F.zoom;
      case 'Focus':
        return F.focus;
      case 'Iris':
        return F.iris;
      case 'IrisEffect':
        return F.irisEffect;
      case 'Frost':
        return F.frost;
      case 'FrostEffect':
        return F.frostEffect;
      case 'Prism':
        return F.prism;
      case 'PrismRotation':
        return F.prismRotation;
      case 'BladeInsertion':
      case 'BladeRotation': {
        const blade = cap.blade;
        const pair: Record<string, [number, string]> = {
          Top: [1, 'A'],
          Bottom: [1, 'B'],
          Left: [2, 'A'],
          Right: [2, 'B'],
        };
        const [n, side] =
          typeof blade === 'string' && pair[blade]
            ? pair[blade]
            : [typeof blade === 'number' ? blade : 1, 'A'];
        return type === 'BladeInsertion' ? `Blade${n}${side}` : `Blade${n}Rot`;
      }
      case 'BladeSystemRotation':
        return 'ShaperRot';
      case 'Fog':
      case 'FogOutput':
        return spec.caps.some((c) => c.fogType === 'Haze') ? F.haze : F.fog;
      case 'NoFunction':
        return F.noFeature;
      case 'Maintenance': {
        if (/reset/i.test(spec.name)) return F.reset;
        if (/lamp/i.test(spec.name)) return F.lamp;
        return fallback();
      }
      default:
        return fallback();
    }
  }

  private wheelAttribute(type: string, cap: UnknownRecord, spec: Spec): string | undefined {
    const info = this.wheelFor(cap, spec);
    let family = info?.family;
    let index = info?.index ?? 1;
    if (!info) {
      const guess = /gobo/i.test(spec.name)
        ? 'gobo'
        : /colou?r/i.test(spec.name)
          ? 'color'
          : undefined;
      if (!guess) return undefined;
      family = guess;
      index = 1;
      this.warnings.add(
        `channel "${spec.name}": referenced wheel is not defined; assuming a ${guess} wheel`,
      );
    }
    switch (type) {
      case 'WheelSlot':
        switch (family) {
          case 'color':
            return indexedAttribute('Color', index);
          case 'gobo':
            return indexedAttribute('Gobo', index);
          case 'animation':
            return indexedAttribute('AnimationWheel', index);
          case 'prism':
            return indexedAttribute('Prism', index);
          case 'frost':
            return indexedAttribute('Frost', index);
          case 'iris':
            return FUNCTION_ATTRIBUTE.iris;
          default:
            return undefined;
        }
      case 'WheelRotation':
        switch (family) {
          case 'color':
            return indexedAttribute('Color', index, 'WheelSpin');
          case 'gobo':
            return indexedAttribute('Gobo', index, 'WheelSpin');
          case 'animation':
            return indexedAttribute('AnimationWheel', index, 'SelectSpin');
          case 'prism':
            return indexedAttribute('Prism', index, 'SelectSpin');
          default:
            return undefined;
        }
      case 'WheelSlotRotation':
        switch (family) {
          case 'gobo':
            return indexedAttribute('Gobo', index, 'Pos');
          case 'animation':
            return indexedAttribute('AnimationWheel', index, 'Pos');
          case 'prism':
            return indexedAttribute('Prism', index, 'Pos');
          case 'color':
            return indexedAttribute('Color', index, 'WheelSpin');
          default:
            return undefined;
        }
      case 'WheelShake':
        return family === 'gobo' ? indexedAttribute('Gobo', index, 'WheelShake') : undefined;
      default:
        return undefined;
    }
  }

  // ---- modes ---------------------------------------------------------------------------

  private expandModeKeys(entries: unknown[]): (string | null)[] {
    const keys: (string | null)[] = [];
    for (const entry of entries) {
      if (entry === null) keys.push(null);
      else if (typeof entry === 'string') keys.push(entry);
      else if (isRecord(entry) && entry.insert === 'matrixChannels') {
        if (!this.matrix) throw new ImportError('matrix channel insert without a matrix');
        const repeat = Array.isArray(entry.repeatFor)
          ? entry.repeatFor.filter((k): k is string => typeof k === 'string')
          : orderedPixelKeys(this.matrix, String(entry.repeatFor));
        const templates = Array.isArray(entry.templateChannels)
          ? (entry.templateChannels as (string | null)[])
          : [];
        if (entry.channelOrder === 'perChannel') {
          for (const t of templates) {
            for (const p of repeat) keys.push(t === null ? null : resolveKey(t, p));
          }
        } else {
          for (const p of repeat) {
            for (const t of templates) keys.push(t === null ? null : resolveKey(t, p));
          }
        }
      } else throw new ImportError('unsupported mode channel entry');
    }
    return keys;
  }

  /** The channel a switching alias points to with the controller at its default value. */
  private resolveSwitch(alias: string, controller: Spec): string | null {
    let chosen: UnknownRecord | undefined;
    for (const cap of controller.caps) {
      const r = cap.dmxRange as number[] | undefined;
      if (r && controller.defaultRaw >= (r[0] ?? 0) && controller.defaultRaw <= (r[1] ?? 0)) {
        chosen = cap;
        break;
      }
    }
    chosen ??= controller.caps[0];
    const sc = chosen && isRecord(chosen.switchChannels) ? chosen.switchChannels : undefined;
    const target = sc?.[alias];
    const alternatives = new Set<string>();
    for (const cap of controller.caps) {
      const t = isRecord(cap.switchChannels) ? cap.switchChannels[alias] : undefined;
      if (typeof t === 'string' && t !== target) alternatives.add(t);
    }
    const picked = typeof target === 'string' ? target : null;
    this.warnings.add(
      `switching channel "${alias}" depends on "${controller.name}"; using ${
        picked === null ? 'an unused slot' : `"${picked}"`
      } (controller default)${alternatives.size > 0 ? `, alternatives: ${[...alternatives].map((a) => `"${a}"`).join(', ')}` : ''}`,
    );
    return picked;
  }

  buildMode(
    index: number,
    modeJson: z.infer<typeof oflFixtureSchema>['modes'][number],
    ids: IdSource,
  ): FixtureMode {
    const keys = this.expandModeKeys(modeJson.channels);
    const slots: (Slot | null)[] = keys.map((key) => {
      if (key === null) return null;
      let entry = this.registry.get(key);
      if (!entry) throw new ImportError(`mode "${modeJson.name}" uses unknown channel "${key}"`);
      if (entry.kind === 'switching') {
        const target = this.resolveSwitch(entry.alias, entry.controller);
        if (target === null) return null;
        entry = this.registry.get(target);
        if (!entry) throw new ImportError(`switching target "${target}" is not a channel`);
        if (entry.kind === 'switching') return null;
      }
      return { spec: entry.spec, level: entry.kind === 'fine' ? entry.level : 0 };
    });

    const coarseAt = new Map<Spec, number>();
    slots.forEach((s, i) => {
      if (s && s.level === 0 && !coarseAt.has(s.spec)) coarseAt.set(s.spec, i);
    });
    const bytesOf = new Map<Spec, number>();
    for (const [spec, at] of coarseAt) {
      let bytes = 1;
      for (;;) {
        const next = slots[at + bytes];
        if (next && next.spec === spec && next.level === bytes) bytes++;
        else break;
      }
      bytesOf.set(spec, bytes);
    }

    // cells -------------------------------------------------------------------------------
    const cellIndexOfPixel = new Map<string, number>();
    const cells: CellDef[] = [];
    const virtual = new Map<string, number>();
    const usesCells = slots.some((s) => s?.spec.pixelKey !== undefined);
    const matrix = this.matrix;
    if (usesCells && matrix) {
      const spacing =
        this.fixture.physical && isRecord(this.fixture.physical.matrixPixels)
          ? this.fixture.physical.matrixPixels.spacing
          : undefined;
      const sp =
        Array.isArray(spacing) &&
        spacing.length === 3 &&
        spacing.every((n) => typeof n === 'number')
          ? (spacing as [number, number, number])
          : undefined;
      matrix.pixels.forEach((p, i) => {
        cellIndexOfPixel.set(p.key, i);
        const cell: CellDef = {
          index: i,
          name: truncate(/^[\d\s(),]+$/.test(p.key) ? `Pixel ${p.key}` : p.key, 200),
        };
        if (sp) {
          // OFL X = left→right, Y = top→bottom, Z = front→back; Beacon z is up.
          cell.offset = {
            x: round(((p.x - 1 - (matrix.count[0] - 1) / 2) * sp[0]) / 1000, 5),
            y: round(((p.z - 1 - (matrix.count[2] - 1) / 2) * sp[2]) / 1000, 5),
            z: round((-(p.y - 1 - (matrix.count[1] - 1) / 2) * sp[1]) / 1000, 5),
          };
        }
        cells.push(cell);
      });
    }
    const cellOf = (pixelKey: string | undefined): number | undefined => {
      if (pixelKey === undefined || !matrix) return undefined;
      const px = cellIndexOfPixel.get(pixelKey);
      if (px !== undefined) return px;
      const members = matrix.groups.get(pixelKey);
      if (members) {
        if (members.length >= matrix.pixels.length) return undefined; // whole fixture
        if (members.length === 1 && members[0] !== undefined)
          return cellIndexOfPixel.get(members[0]);
        let v = virtual.get(pixelKey);
        if (v === undefined) {
          v = cells.length;
          virtual.set(pixelKey, v);
          const memberCells = members
            .map((k) => cellIndexOfPixel.get(k))
            .filter((i): i is number => i !== undefined);
          cells.push({
            index: v,
            name: truncate(`Group ${pixelKey}`, 200),
            members: memberCells,
          });
        }
        return v;
      }
      return undefined;
    };

    // channels ----------------------------------------------------------------------------
    interface Pending {
      offset: number;
      spec: Spec;
      attribute: string;
      resolution: 8 | 16 | 24;
      cell: number | undefined;
      score: number;
    }
    const pending: Pending[] = [];
    slots.forEach((slot, offset) => {
      if (!slot) return;
      const { spec, level } = slot;
      const bytes = bytesOf.get(spec) ?? 1;
      const coarseOffset = coarseAt.get(spec);
      const attached = level > 0 && coarseOffset !== undefined && level < bytes;
      if (attached) return; // part of its coarse channel
      let attribute = this.attributeFor(spec);
      let resolution: 8 | 16 | 24 = 8;
      if (level === 0) resolution = bytes === 1 ? 8 : bytes === 2 ? 16 : 24;
      else {
        attribute = `${attribute}${level === 1 ? 'Fine' : 'Ultra'}`.slice(0, 64);
        this.warnings.add(
          `fine channel of "${spec.name}" is not adjacent to its coarse channel in mode "${modeJson.name}"; kept as a separate 8-bit channel "${attribute}"`,
        );
      }
      const cell = cellOf(spec.pixelKey);
      // The channel that really is the master keeps the base attribute name.
      let score = 1;
      if (cell === undefined) score += 1;
      if (/^(master )?(dimmer|intensity)( master)?$/i.test(spec.name)) score += 2;
      pending.push({ offset, spec, attribute, resolution, cell, score });
    });

    const renamed: string[] = [];
    const byGroup = new Map<string, Pending[]>();
    for (const p of pending) {
      if (p.attribute === FUNCTION_ATTRIBUTE.noFeature) continue;
      const g = `${p.cell ?? ''}`;
      byGroup.set(g, [...(byGroup.get(g) ?? []), p]);
    }
    for (const group of byGroup.values()) {
      const used = new Set<string>();
      const ordered = [...group].sort((a, b) => b.score - a.score || a.offset - b.offset);
      for (const p of ordered) {
        const bumped = bumpAttribute(p.attribute, used);
        if (bumped !== p.attribute) {
          renamed.push(`${p.attribute} -> ${bumped} ("${p.spec.name}")`);
          p.attribute = bumped;
        }
        used.add(p.attribute);
      }
    }
    if (renamed.length > 0) {
      const shown = renamed.slice(0, 6).join(', ');
      this.warnings.add(
        `mode "${modeJson.name}": ${renamed.length} duplicate attribute(s) renamed: ${shown}${renamed.length > 6 ? ', ...' : ''}`,
      );
    }

    const channels: ChannelDef[] = pending
      .sort((a, b) => a.offset - b.offset)
      .map((p) => {
        const { spec } = p;
        const def: ChannelDef = {
          offset: p.offset,
          attribute: p.attribute,
          resolution: p.resolution,
          default: Math.min(1, spec.defaultRaw / maxDmx(spec.valueBytes)),
        };
        def.name = truncate(spec.name, 200);
        const precedence = spec.json.precedence;
        if (precedence === 'HTP' || precedence === 'LTP') def.precedence = precedence;
        if (p.cell !== undefined) def.cell = p.cell;
        if (spec.highlightRaw !== undefined) {
          def.highlight = Math.min(1, spec.highlightRaw / maxDmx(spec.valueBytes));
        }
        const caps = this.capabilitiesFor(spec, p.resolution / 8);
        if (caps) def.capabilities = caps;
        return def;
      });

    const mode: FixtureMode = {
      id: ids.mode(index, modeJson.name),
      name: truncate(cleanText(modeJson.name), 200),
      footprint: Math.max(1, slots.length),
      channels,
    };
    if (cells.length > 0) mode.cells = cells;
    if (isRecord(modeJson.physical)) {
      const p = modeJson.physical;
      if ('power' in p || 'weight' in p || isRecord(p.lens)) {
        this.warnings.add(
          `mode "${modeJson.name}": mode-specific physical overrides are not represented`,
        );
      }
    }
    return mode;
  }

  private capabilitiesFor(spec: Spec, bytes: number): Capability[] | undefined {
    if (spec.caps.length === 0) return undefined;
    if (spec.caps.length === 1 && spec.caps[0] && isPlainSingleCapability(spec.caps[0]))
      return undefined;
    const wheels = new Map<string, Wheel>([...this.wheels].map(([n, w]) => [n, w.wheel]));
    const usedIds = new Set<string>();
    return spec.caps.map((cap) =>
      convertCapability(
        cap,
        { channelName: spec.name, valueBytes: spec.valueBytes, bytes, wheels },
        usedIds,
      ),
    );
  }

  emitters(): Emitter[] {
    const out = new Map<string, Emitter>();
    for (const spec of this.specs) {
      for (const cap of spec.caps) {
        if (cap.type !== 'ColorIntensity') continue;
        const key = colorKey(asText(cap.color));
        const comp = key ? COLOR_COMPONENTS[key] : undefined;
        if (!key || !comp || out.has(key)) continue;
        const e: Emitter = { name: comp.name, color: comp.hex };
        const attr = colorAttribute(key, this.subtractiveColors);
        if (attr) e.attribute = attr;
        out.set(key, e);
      }
    }
    return [...out.values()];
  }

  /** Largest Pan / Tilt angle span (degrees) found in any channel. */
  panTiltRange(type: 'Pan' | 'Tilt'): number | undefined {
    let best: number | undefined;
    for (const spec of this.specs) {
      for (const cap of spec.caps) {
        if (cap.type !== type) continue;
        const r = readRange(cap, 'angle');
        if (!r || r.from.unit !== 'deg' || r.to.unit !== 'deg') continue;
        const span = Math.abs(r.to.value - r.from.value);
        if (span > 0 && (best === undefined || span > best)) best = span;
      }
    }
    return best;
  }
}

/**
 * Convert one Open Fixture Library fixture (the parsed `fixtures/<manufacturer>/<fixture>.json`)
 * to a Beacon profile.
 */
export function importOfl(json: unknown, options: OflImportOptions): ImportResult {
  const parsed = oflFixtureSchema.safeParse(json);
  if (!parsed.success) throw new ImportError(`not an OFL fixture: ${formatIssues(parsed.error)}`);
  const fixture = parsed.data;
  const ids = new IdSource(options.idSeed);

  let conv: Converter;
  try {
    conv = new Converter(fixture);
  } catch (e) {
    if (e instanceof ImportError) throw e;
    throw new ImportError(
      `could not read OFL fixture: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const modes = fixture.modes.map((m, i) => conv.buildMode(i, m, ids));

  const profile: FixtureProfile = {
    id: ids.profile(),
    manufacturer: truncate(cleanText(options.manufacturerName ?? options.manufacturerKey), 200),
    model: truncate(cleanText(fixture.name), 200),
    shortName: truncate(cleanText(fixture.shortName ?? fixture.name), 32),
    revision: '1',
    source: 'ofl',
    sourceRef: `${options.manufacturerKey}/${options.fixtureKey}`,
    modes,
  };
  if ((fixture.shortName ?? fixture.name).length > 32) {
    conv.warnings.add('short name truncated to 32 characters');
  }
  if (fixture.rdm && options.manufacturerRdmId !== undefined) {
    profile.rdm = { manufacturerId: options.manufacturerRdmId, modelId: fixture.rdm.modelId };
  } else if (fixture.rdm) {
    conv.warnings.add(
      'fixture has an RDM model id but its manufacturer has no RDM id; RDM data dropped',
    );
  }

  // physical
  const phys = fixture.physical;
  const physical: NonNullable<FixtureProfile['physical']> = {};
  const weight = toNumber(phys?.weight);
  if (weight && weight > 0) physical.weightKg = weight;
  const power = toNumber(phys?.power);
  if (power && power > 0) physical.powerW = power;
  if (phys && isRecord(phys.lens) && Array.isArray(phys.lens.degreesMinMax)) {
    const [a, b] = phys.lens.degreesMinMax as unknown[];
    if (typeof a === 'number' && typeof b === 'number' && a > 0 && b > 0) {
      physical.beamAngleDeg = [Math.min(a, b), Math.max(a, b)];
    } else {
      conv.warnings.add('lens angle range contains 0; beam angle not set');
    }
  }
  const pan = conv.panTiltRange('Pan');
  if (pan) physical.panRangeDeg = pan;
  const tilt = conv.panTiltRange('Tilt');
  if (tilt) physical.tiltRangeDeg = tilt;
  if (Object.keys(physical).length > 0) profile.physical = physical;

  const emitters = conv.emitters();
  if (emitters.length > 0) profile.emitters = emitters;
  if (conv.wheels.size > 0) profile.wheels = [...conv.wheels.values()].map((w) => w.wheel);

  const checked = fixtureProfileSchema.safeParse(profile);
  if (!checked.success) {
    throw new ImportError(`converted profile is invalid: ${formatIssues(checked.error)}`);
  }
  const result: ImportResult = {
    profile: checked.data,
    warnings: conv.warnings.list,
    categories: fixture.categories ?? [],
  };
  if (checked.data.rdm) {
    // OFL `rdmPersonalityIndex`: which RDM personality selects this mode (for auto-match).
    const personalities = fixture.modes.map((m) => {
      const index: unknown = m.rdmPersonalityIndex;
      return typeof index === 'number' && Number.isInteger(index) && index >= 0 ? index : undefined;
    });
    if (personalities.some((p) => p !== undefined)) result.rdmPersonalities = personalities;
  }
  return result;
}
