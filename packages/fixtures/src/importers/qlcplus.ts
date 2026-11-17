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
import { WarningSink, cleanText, normalizeHex, round, slugify, truncate } from '../util.js';
import { attr, child, children, numAttr, parseXml, text } from '../xml.js';
import type { XmlNode } from '../xml.js';

export type QlcPlusImportOptions = ImportOptions;

interface QlcCap {
  min: number;
  max: number;
  preset?: string;
  res1?: string;
  res2?: string;
  name: string;
}

interface QlcChannel {
  name: string;
  preset?: string;
  group?: string;
  /** 0 = MSB / only byte, 1 = LSB (fine). */
  byte: number;
  colour?: string;
  defaultValue?: number;
  caps: QlcCap[];
}

/** What a QLC+ channel preset means: Beacon function key (or attribute) plus fine flag. */
interface PresetInfo {
  attribute: string;
  fine?: boolean;
  /** Direction implied by the preset name, as a physical % range over the whole channel. */
  physical?: [number, number];
  group: string;
}

const P = FUNCTION_ATTRIBUTE;
function colorPreset(key: string, fine: boolean): PresetInfo {
  const attribute = colorAttribute(key, false) ?? customAttribute(key);
  return { attribute, fine, group: 'Intensity' };
}

const PRESETS: Readonly<Record<string, PresetInfo>> = {
  IntensityMasterDimmer: { attribute: P.intensity, group: 'Intensity' },
  IntensityMasterDimmerFine: { attribute: P.intensity, fine: true, group: 'Intensity' },
  IntensityDimmer: { attribute: P.intensity, group: 'Intensity' },
  IntensityDimmerFine: { attribute: P.intensity, fine: true, group: 'Intensity' },
  IntensityRed: colorPreset('red', false),
  IntensityRedFine: colorPreset('red', true),
  IntensityGreen: colorPreset('green', false),
  IntensityGreenFine: colorPreset('green', true),
  IntensityBlue: colorPreset('blue', false),
  IntensityBlueFine: colorPreset('blue', true),
  IntensityCyan: colorPreset('cyan', false),
  IntensityCyanFine: colorPreset('cyan', true),
  IntensityMagenta: colorPreset('magenta', false),
  IntensityMagentaFine: colorPreset('magenta', true),
  IntensityYellow: colorPreset('yellow', false),
  IntensityYellowFine: colorPreset('yellow', true),
  IntensityAmber: colorPreset('amber', false),
  IntensityAmberFine: colorPreset('amber', true),
  IntensityWhite: colorPreset('white', false),
  IntensityWhiteFine: colorPreset('white', true),
  IntensityUV: colorPreset('uv', false),
  IntensityUVFine: colorPreset('uv', true),
  IntensityIndigo: colorPreset('indigo', false),
  IntensityIndigoFine: colorPreset('indigo', true),
  IntensityLime: colorPreset('lime', false),
  IntensityLimeFine: colorPreset('lime', true),
  IntensityHue: { attribute: P.hue, group: 'Intensity' },
  IntensityHueFine: { attribute: P.hue, fine: true, group: 'Intensity' },
  IntensitySaturation: { attribute: P.saturation, group: 'Intensity' },
  IntensitySaturationFine: { attribute: P.saturation, fine: true, group: 'Intensity' },
  IntensityLightness: { attribute: P.brightness, group: 'Intensity' },
  IntensityLightnessFine: { attribute: P.brightness, fine: true, group: 'Intensity' },
  IntensityValue: { attribute: P.brightness, group: 'Intensity' },
  IntensityValueFine: { attribute: P.brightness, fine: true, group: 'Intensity' },
  PositionPan: { attribute: P.pan, group: 'Pan' },
  PositionPanFine: { attribute: P.pan, fine: true, group: 'Pan' },
  PositionTilt: { attribute: P.tilt, group: 'Tilt' },
  PositionTiltFine: { attribute: P.tilt, fine: true, group: 'Tilt' },
  PositionXAxis: { attribute: 'XYZ_X', group: 'Pan' },
  PositionYAxis: { attribute: 'XYZ_Y', group: 'Tilt' },
  SpeedPanSlowFast: { attribute: P.panTiltSpeed, physical: [0, 100], group: 'Speed' },
  SpeedPanFastSlow: { attribute: P.panTiltSpeed, physical: [100, 0], group: 'Speed' },
  SpeedTiltSlowFast: { attribute: P.panTiltSpeed, physical: [0, 100], group: 'Speed' },
  SpeedTiltFastSlow: { attribute: P.panTiltSpeed, physical: [100, 0], group: 'Speed' },
  SpeedPanTiltSlowFast: { attribute: P.panTiltSpeed, physical: [0, 100], group: 'Speed' },
  SpeedPanTiltFastSlow: { attribute: P.panTiltSpeed, physical: [100, 0], group: 'Speed' },
  ColorMacro: { attribute: P.colorMacro, group: 'Colour' },
  ColorWheel: { attribute: 'Color1', group: 'Colour' },
  ColorWheelFine: { attribute: 'Color1', fine: true, group: 'Colour' },
  ColorRGBMixer: { attribute: customAttribute('ColorRGBMixer'), group: 'Colour' },
  ColorCTOMixer: { attribute: P.cto, group: 'Colour' },
  ColorCTCMixer: { attribute: P.colorTemperature, group: 'Colour' },
  ColorCTBMixer: { attribute: P.ctb, group: 'Colour' },
  GoboWheel: { attribute: 'Gobo1', group: 'Gobo' },
  GoboWheelFine: { attribute: 'Gobo1', fine: true, group: 'Gobo' },
  GoboIndex: { attribute: 'Gobo1Pos', group: 'Gobo' },
  GoboIndexFine: { attribute: 'Gobo1Pos', fine: true, group: 'Gobo' },
  ShutterStrobeSlowFast: { attribute: P.strobe, physical: [0, 100], group: 'Shutter' },
  ShutterStrobeFastSlow: { attribute: P.strobe, physical: [100, 0], group: 'Shutter' },
  ShutterIrisMinToMax: { attribute: P.iris, physical: [0, 100], group: 'Shutter' },
  ShutterIrisMaxToMin: { attribute: P.iris, physical: [100, 0], group: 'Shutter' },
  ShutterIrisFine: { attribute: P.iris, fine: true, group: 'Shutter' },
  BeamFocusNearFar: { attribute: P.focus, physical: [0, 100], group: 'Beam' },
  BeamFocusFarNear: { attribute: P.focus, physical: [100, 0], group: 'Beam' },
  BeamFocusFine: { attribute: P.focus, fine: true, group: 'Beam' },
  BeamZoomSmallBig: { attribute: P.zoom, physical: [0, 100], group: 'Beam' },
  BeamZoomBigSmall: { attribute: P.zoom, physical: [100, 0], group: 'Beam' },
  BeamZoomFine: { attribute: P.zoom, fine: true, group: 'Beam' },
  PrismRotationSlowFast: { attribute: P.prismRotation, physical: [0, 100], group: 'Prism' },
  PrismRotationFastSlow: { attribute: P.prismRotation, physical: [100, 0], group: 'Prism' },
  NoFunction: { attribute: P.noFeature, group: 'Nothing' },
};

/** Capability presets that describe a physical range over the capability's DMX span. */
const CAP_PHYSICAL: Readonly<Record<string, [number, number, string]>> = {
  SlowToFast: [0, 100, '%'],
  FastToSlow: [100, 0, '%'],
  NearToFar: [0, 100, '%'],
  FarToNear: [100, 0, '%'],
  SmallToBig: [0, 100, '%'],
  BigToSmall: [100, 0, '%'],
  StrobeSlowToFast: [0, 100, '%'],
  StrobeFastToSlow: [100, 0, '%'],
  StrobeRandomSlowToFast: [0, 100, '%'],
  StrobeRandomFastToSlow: [100, 0, '%'],
  PulseSlowToFast: [0, 100, '%'],
  PulseFastToSlow: [100, 0, '%'],
  RampUpSlowToFast: [0, 100, '%'],
  RampUpFastToSlow: [100, 0, '%'],
  RampDownSlowToFast: [0, 100, '%'],
  RampDownFastToSlow: [100, 0, '%'],
  RotationClockwiseSlowToFast: [0, 100, '%'],
  RotationClockwiseFastToSlow: [100, 0, '%'],
  RotationCounterClockwiseSlowToFast: [0, -100, '%'],
  RotationCounterClockwiseFastToSlow: [-100, 0, '%'],
};

function capKind(cap: QlcCap, inWheel: boolean): Capability['kind'] {
  const p = cap.preset ?? '';
  if (p === 'ShutterOpen') return 'open';
  if (p === 'ShutterClose') return 'closed';
  if (/^(Strobe|Pulse|RampUp|RampDown)/.test(p)) return 'strobe';
  if (/^Rotation/.test(p) || p === 'GoboShakeMacro') return 'rotation';
  if (
    p === 'ColorMacro' ||
    p === 'ColorDoubleMacro' ||
    p === 'GoboMacro' ||
    p === 'ColorWheelIndex'
  ) {
    return inWheel ? 'slot' : 'macro';
  }
  if (/^Reset/.test(p)) return 'reset';
  if (/^(Lamp|SilentMode|Prism)/.test(p)) return 'other';
  if (/^no function$/i.test(cap.name)) return 'other';
  if (/^open$/i.test(cap.name) && inWheel) return 'open';
  return 'generic';
}

interface WheelBuild {
  wheel: Wheel;
  /** capability index -> slot index */
  slotOfCap: Map<number, number>;
}

class Qlc {
  readonly warnings = new WarningSink();
  readonly channels = new Map<string, QlcChannel>();
  readonly wheels: Wheel[] = [];
  private readonly wheelByChannel = new Map<string, WheelBuild>();
  private readonly attrByChannel = new Map<string, string>();
  private readonly counters: Record<string, number> = { color: 0, gobo: 0 };

  addChannel(node: XmlNode): void {
    const name = attr(node, 'Name');
    if (!name) return;
    const groupNode = child(node, 'Group');
    const caps: QlcCap[] = [];
    for (const c of children(node, 'Capability')) {
      const min = numAttr(c, 'Min');
      const max = numAttr(c, 'Max');
      if (min === undefined || max === undefined || min > max) {
        this.warnings.add(`channel "${name}": capability with invalid range ignored`);
        continue;
      }
      const cap: QlcCap = {
        min: Math.max(0, min),
        max: Math.min(255, max),
        name: cleanText(text(c)),
      };
      const preset = attr(c, 'Preset');
      const res1 = attr(c, 'Res1') ?? attr(c, 'Color') ?? attr(c, 'Resource');
      const res2 = attr(c, 'Res2') ?? attr(c, 'Color2');
      if (preset) cap.preset = preset;
      else if (attr(c, 'Color')) cap.preset = attr(c, 'Color2') ? 'ColorDoubleMacro' : 'ColorMacro';
      else if (attr(c, 'Resource')) cap.preset = 'GoboMacro';
      if (res1) cap.res1 = res1;
      if (res2) cap.res2 = res2;
      if (children(c, 'Alias').length > 0) {
        this.warnings.add(
          `channel "${name}": capability aliases (mode-specific renames) are ignored`,
        );
      }
      caps.push(cap);
    }
    const ch: QlcChannel = { name, byte: Number(attr(groupNode, 'Byte') ?? 0) === 1 ? 1 : 0, caps };
    const preset = attr(node, 'Preset');
    if (preset) ch.preset = preset;
    const group = text(groupNode);
    if (group) ch.group = group;
    const colour = text(child(node, 'Colour'));
    if (colour) ch.colour = colour;
    const def = numAttr(node, 'Default');
    if (def !== undefined) ch.defaultValue = def;
    this.channels.set(name, ch);
  }

  // ---- wheel construction --------------------------------------------------------------

  private wheelFor(ch: QlcChannel, kind: 'color' | 'gobo'): WheelBuild | undefined {
    const existing = this.wheelByChannel.get(ch.name);
    if (existing) return existing;
    const slots: WheelSlot[] = [];
    let splitColours = 0;
    const slotOfCap = new Map<number, number>();
    const slotByResource = new Map<string, number>();
    ch.caps.forEach((cap, i) => {
      const p = cap.preset;
      if (kind === 'color' && (p === 'ColorMacro' || p === 'ColorDoubleMacro')) {
        const slot: WheelSlot = { name: truncate(cap.name || 'Color', 200) };
        const hex = normalizeHex(cap.res1);
        if (hex) slot.color = hex;
        if (p === 'ColorDoubleMacro' && cap.res2) splitColours++;
        slotOfCap.set(i, slots.length);
        slots.push(slot);
      } else if (
        kind === 'gobo' &&
        (p === 'GoboMacro' || p === 'GoboShakeMacro' || p === 'GenericPicture')
      ) {
        const res = cap.res1;
        const known = res !== undefined ? slotByResource.get(res) : undefined;
        if (known !== undefined && p === 'GoboShakeMacro') {
          slotOfCap.set(i, known);
          return;
        }
        const slot: WheelSlot = { name: truncate(cap.name || 'Gobo', 200) };
        if (res) slot.mediaRef = res;
        if (res && /(^|\/)open\.[a-z]+$/i.test(res)) slot.name = 'Open';
        slotOfCap.set(i, slots.length);
        if (res && !slotByResource.has(res)) slotByResource.set(res, slots.length);
        slots.push(slot);
      }
    });
    if (splitColours > 0) {
      this.warnings.add(
        `channel "${ch.name}": ${splitColours} split-colour slot(s) keep only their first colour as swatch`,
      );
    }
    if (slots.length === 0) return undefined;
    this.counters[kind] = (this.counters[kind] ?? 0) + 1;
    const wheel: Wheel = {
      id: `${kind}-wheel-${this.counters[kind]}-${slugify(ch.name, 30)}`.slice(0, 64),
      name: truncate(ch.name, 200),
      kind,
      slots,
    };
    this.wheels.push(wheel);
    const build = { wheel, slotOfCap };
    this.wheelByChannel.set(ch.name, build);
    return build;
  }

  wheelBuildOf(ch: QlcChannel): WheelBuild | undefined {
    return this.wheelByChannel.get(ch.name);
  }

  // ---- attribute classification ----------------------------------------------------------

  /** Attribute of the channel's coarse byte. For fine channels see `fineOf`. */
  attributeFor(ch: QlcChannel): string {
    const cached = this.attrByChannel.get(ch.name);
    if (cached) return cached;
    const a = this.classify(ch);
    this.attrByChannel.set(ch.name, a);
    return a;
  }

  /** For a fine channel: the identity (attribute) of the coarse channel it extends. */
  isFine(ch: QlcChannel): boolean {
    if (ch.preset && PRESETS[ch.preset]) return PRESETS[ch.preset]?.fine === true;
    return ch.byte === 1;
  }

  groupOf(ch: QlcChannel): string {
    if (ch.preset) return PRESETS[ch.preset]?.group ?? ch.group ?? 'Nothing';
    return ch.group ?? 'Nothing';
  }

  private fallback(ch: QlcChannel): string {
    const attribute = this.refine(ch, customAttribute(ch.name));
    if (attribute.startsWith('Control_')) {
      this.warnings.add(`channel "${ch.name}" has no GDTF equivalent; mapped to ${attribute}`);
    }
    return attribute;
  }

  private refine(ch: QlcChannel, attribute: string): string {
    if (!attribute.startsWith('Control_')) return attribute;
    const n = ch.name;
    if (/reset/i.test(n)) return P.reset;
    if (/\blamp\b/i.test(n)) return P.lamp;
    if (/dimmer curve|^curve$/i.test(n)) return 'DimmerCurve';
    if (/\bfan\b/i.test(n)) return P.fan;
    return attribute;
  }

  private classify(ch: QlcChannel): string {
    if (ch.preset) {
      const info = PRESETS[ch.preset];
      if (!info) {
        this.warnings.add(`channel "${ch.name}": unknown preset "${ch.preset}"`);
      } else if (ch.preset === 'ColorWheel' || ch.preset === 'ColorWheelFine') {
        return this.wheelFor(ch, 'color') ? this.colorWheelAttribute(ch) : info.attribute;
      } else if (ch.preset === 'GoboWheel' || ch.preset === 'GoboWheelFine') {
        return this.wheelFor(ch, 'gobo') ? this.goboWheelAttribute(ch) : info.attribute;
      } else {
        return info.attribute;
      }
    }
    const name = ch.name;
    const hasPreset = (re: RegExp): boolean => ch.caps.some((c) => c.preset && re.test(c.preset));
    switch (ch.group) {
      case 'Intensity': {
        if (ch.colour) {
          const key = colorKey(ch.colour);
          const attr = key ? colorAttribute(key, false) : undefined;
          if (attr) return attr;
        }
        if (/saturation/i.test(name)) return P.saturation;
        if (/\bhue\b/i.test(name)) return P.hue;
        return P.intensity;
      }
      case 'Colour': {
        const wheel = this.wheelFor(ch, 'color');
        if (wheel) return this.colorWheelAttribute(ch);
        if (/\bcto\b/i.test(name)) return P.cto;
        if (/\bctb\b/i.test(name)) return P.ctb;
        if (/temperature|\bctc\b/i.test(name)) return P.colorTemperature;
        return P.colorMacro;
      }
      case 'Gobo': {
        if (this.wheelFor(ch, 'gobo')) return this.goboWheelAttribute(ch);
        if (/rot|index|spin|angle/i.test(name))
          return indexedAttribute('Gobo', Math.max(1, this.counters.gobo ?? 1), 'Pos');
        return this.fallback(ch);
      }
      case 'Pan':
        return P.pan;
      case 'Tilt':
        return P.tilt;
      case 'Shutter':
        return hasPreset(/^(Strobe|Pulse|Ramp)/) || /strobe/i.test(name) ? P.strobe : P.shutter;
      case 'Prism':
        return /rot|spin/i.test(name) || hasPreset(/^Rotation/) ? P.prismRotation : P.prism;
      case 'Speed': {
        if (/pan|tilt|move|position/i.test(name)) return P.panTiltSpeed;
        if (/strobe/i.test(name)) return P.strobeRate;
        if (/effect|program|auto|macro/i.test(name)) return P.effectRate;
        return this.fallback(ch);
      }
      case 'Beam': {
        if (/zoom/i.test(name)) return P.zoom;
        if (/focus/i.test(name)) return P.focus;
        if (/iris/i.test(name)) return P.iris;
        if (/frost/i.test(name)) return P.frost;
        if (/shutter|strobe/i.test(name)) return P.strobe;
        return this.fallback(ch);
      }
      case 'Effect': {
        if (
          /effect|fx|program|chase|auto|macro|pattern|mode/i.test(name) &&
          !/reset|special/i.test(name)
        ) {
          return P.effect;
        }
        return this.fallback(ch);
      }
      case 'Maintenance':
        return this.fallback(ch);
      default:
        return this.fallback(ch);
    }
  }

  private colorWheelAttribute(ch: QlcChannel): string {
    const w = this.wheelByChannel.get(ch.name);
    const idx = w ? this.wheels.filter((x) => x.kind === 'color').indexOf(w.wheel) + 1 : 1;
    return indexedAttribute('Color', Math.max(1, idx));
  }

  private goboWheelAttribute(ch: QlcChannel): string {
    const w = this.wheelByChannel.get(ch.name);
    const idx = w ? this.wheels.filter((x) => x.kind === 'gobo').indexOf(w.wheel) + 1 : 1;
    return indexedAttribute('Gobo', Math.max(1, idx));
  }

  // ---- capabilities ---------------------------------------------------------------------

  capabilities(ch: QlcChannel, bytes: number): Capability[] | undefined {
    const wheelBuild = this.wheelByChannel.get(ch.name);
    const physicalPreset = ch.preset ? PRESETS[ch.preset]?.physical : undefined;
    if (ch.caps.length === 0) {
      if (physicalPreset) {
        return [
          {
            id: 'range',
            name: truncate(`${ch.name}`, 200),
            kind: 'generic',
            dmxFrom: 0,
            dmxTo: 256 ** bytes - 1,
            physicalFrom: physicalPreset[0],
            physicalTo: physicalPreset[1],
            physicalUnit: '%',
          },
        ];
      }
      return undefined;
    }
    const used = new Set<string>();
    return ch.caps.map((cap, i) => {
      const name = truncate(cap.name || cap.preset || `Range ${cap.min}-${cap.max}`, 200);
      let id = slugify(name, 60, 'cap');
      if (used.has(id)) {
        let n = 2;
        while (used.has(`${id}-${n}`)) n++;
        id = `${id}-${n}`;
      }
      used.add(id);
      const out: Capability = {
        id,
        name,
        kind: capKind(cap, wheelBuild !== undefined),
        dmxFrom: bytes === 2 ? cap.min * 256 : cap.min,
        dmxTo: bytes === 2 ? cap.max * 256 + 255 : cap.max,
      };
      const phys = cap.preset ? CAP_PHYSICAL[cap.preset] : undefined;
      if (phys) {
        out.physicalFrom = phys[0];
        out.physicalTo = phys[1];
        out.physicalUnit = phys[2];
      } else if (cap.preset && /Frequency$/.test(cap.preset) && cap.res1 !== undefined) {
        const hz = Number(cap.res1);
        if (Number.isFinite(hz)) {
          out.physicalFrom = hz;
          out.physicalTo = hz;
          out.physicalUnit = 'Hz';
        }
      } else if (cap.preset && /FreqRange$/.test(cap.preset)) {
        const a = Number(cap.res1);
        const b = Number(cap.res2);
        if (Number.isFinite(a) && Number.isFinite(b)) {
          out.physicalFrom = a;
          out.physicalTo = b;
          out.physicalUnit = 'Hz';
        }
      } else if (physicalPreset && ch.caps.length === 1) {
        out.physicalFrom = physicalPreset[0];
        out.physicalTo = physicalPreset[1];
        out.physicalUnit = '%';
      }
      const slot = wheelBuild?.slotOfCap.get(i);
      if (wheelBuild && slot !== undefined) {
        out.wheelId = wheelBuild.wheel.id;
        out.slotIndex = slot;
      }
      return out;
    });
  }
}

const TYPE_CATEGORY: Readonly<Record<string, string>> = {
  'Color Changer': 'Color Changer',
  'Moving Head': 'Moving Head',
  Scanner: 'Scanner',
  Smoke: 'Smoke',
  Hazer: 'Hazer',
  Strobe: 'Strobe',
  Laser: 'Laser',
  Dimmer: 'Dimmer',
  Effect: 'Effect',
  Flower: 'Flower',
  Fan: 'Fan',
  'LED Bar (Beams)': 'Pixel Bar',
  'LED Bar (Pixels)': 'Pixel Bar',
  Other: 'Other',
};

/**
 * Convert a QLC+ fixture definition (`.qxf`, XML text) to a Beacon profile.
 * Heads become cells, `Byte="1"` / `*Fine` channels become the low byte of 16-bit channels,
 * wheel-like channels (colour / gobo capabilities with resources) become wheels.
 */
export function importQlcPlus(xml: string, options: QlcPlusImportOptions = {}): ImportResult {
  const root = parseXml(xml, 'FixtureDefinition');
  const manufacturer = cleanText(text(child(root, 'Manufacturer')));
  const model = cleanText(text(child(root, 'Model')));
  if (!manufacturer || !model) throw new ImportError('QLC+ definition lacks Manufacturer or Model');
  const type = cleanText(text(child(root, 'Type')));

  const q = new Qlc();
  for (const node of children(root, 'Channel')) q.addChannel(node);
  // Build wheels in definition order so wheel indices (Color1, Gobo2, ...) are stable.
  for (const ch of q.channels.values()) q.attributeFor(ch);

  const ids = new IdSource(options.idSeed);
  const physicalNode = child(root, 'Physical');
  const physicalW = numAttr(child(physicalNode, 'Dimensions'), 'Width');
  const physicalH = numAttr(child(physicalNode, 'Dimensions'), 'Height');
  const layout = child(physicalNode, 'Layout');
  const layoutW = numAttr(layout, 'Width');
  const layoutH = numAttr(layout, 'Height');

  const modes: FixtureMode[] = [];
  children(root, 'Mode').forEach((modeNode, modeIndex) => {
    const modeName = attr(modeNode, 'Name') ?? `Mode ${modeIndex + 1}`;
    const numbered = children(modeNode, 'Channel')
      .map((c) => ({ number: numAttr(c, 'Number'), name: text(c) }))
      .filter((c): c is { number: number; name: string } => c.number !== undefined && c.number >= 0)
      .sort((a, b) => a.number - b.number);
    if (numbered.length === 0) {
      q.warnings.add(`mode "${modeName}" has no channels; skipped`);
      return;
    }
    const footprint = (numbered[numbered.length - 1]?.number ?? 0) + 1;
    if (footprint > 512) {
      q.warnings.add(`mode "${modeName}" exceeds 512 channels; skipped`);
      return;
    }
    const byNumber = new Map(numbered.map((c) => [c.number, c.name]));

    // heads -> cells
    const heads = children(modeNode, 'Head');
    const cellOfChannel = new Map<number, number>();
    const cells: CellDef[] = [];
    if (heads.length > 0) {
      const grid =
        layoutW && layoutH && layoutW * layoutH === heads.length && physicalW && physicalH
          ? { w: layoutW, h: layoutH }
          : undefined;
      heads.forEach((h, i) => {
        for (const c of children(h, 'Channel')) {
          const n = Number(text(c));
          if (Number.isInteger(n) && !cellOfChannel.has(n)) cellOfChannel.set(n, i);
        }
        const cell: CellDef = { index: i, name: `Head ${i + 1}` };
        if (grid && physicalW && physicalH) {
          const col = i % grid.w;
          const row = Math.floor(i / grid.w);
          cell.offset = {
            x: round(((col - (grid.w - 1) / 2) * (physicalW / grid.w)) / 1000, 5),
            y: 0,
            z: round((-(row - (grid.h - 1) / 2) * (physicalH / grid.h)) / 1000, 5),
          };
        }
        cells.push(cell);
      });
    }

    // resolve fine bytes: LSB channel extends the nearest preceding MSB channel with the same identity
    interface Item {
      offset: number;
      ch: QlcChannel;
    }
    const items: Item[] = [];
    for (const [number, name] of byNumber) {
      const ch = q.channels.get(name);
      if (!ch) {
        q.warnings.add(`mode "${modeName}": channel "${name}" is not defined; left unused`);
        continue;
      }
      items.push({ offset: number, ch });
    }
    const fineOf = new Map<Item, Item>(); // fine -> coarse
    const attributeOfFine = new Map<Item, string>();
    for (const it of items) {
      if (!q.isFine(it.ch)) continue;
      const before = items.find((c) => c.offset === it.offset - 1);
      if (
        before &&
        !q.isFine(before.ch) &&
        !new Set(fineOf.values()).has(before) &&
        (q.groupOf(before.ch) === q.groupOf(it.ch) ||
          q.attributeFor(before.ch) === q.attributeFor(it.ch))
      ) {
        fineOf.set(it, before);
      } else {
        // not adjacent: remember which coarse channel it extends (nearest preceding, same group)
        const coarse = items
          .filter(
            (c) => !q.isFine(c.ch) && c.offset < it.offset && q.groupOf(c.ch) === q.groupOf(it.ch),
          )
          .sort((a, b) => b.offset - a.offset)[0];
        attributeOfFine.set(it, coarse ? q.attributeFor(coarse.ch) : q.attributeFor(it.ch));
      }
    }
    const hasFine = new Set<Item>([...fineOf.values()]);

    const pending: { item: Item; attribute: string; resolution: 8 | 16; cell?: number }[] = [];
    for (const it of items) {
      if (fineOf.has(it)) continue; // merged into its coarse channel
      let attribute = attributeOfFine.get(it) ?? q.attributeFor(it.ch);
      const fine = q.isFine(it.ch);
      if (fine) {
        attribute = `${attribute}Fine`.slice(0, 64);
        q.warnings.add(
          `mode "${modeName}": fine channel "${it.ch.name}" is not adjacent to its coarse channel; kept as separate 8-bit channel "${attribute}"`,
        );
      }
      const entry: { item: Item; attribute: string; resolution: 8 | 16; cell?: number } = {
        item: it,
        attribute,
        resolution: hasFine.has(it) ? 16 : 8,
      };
      const cell = cellOfChannel.get(it.offset);
      if (cell !== undefined) entry.cell = cell;
      pending.push(entry);
    }

    // unique attribute per cell (master dimmer keeps `Dimmer`)
    const renamed: string[] = [];
    const groups = new Map<string, typeof pending>();
    for (const p of pending) {
      if (p.attribute === FUNCTION_ATTRIBUTE.noFeature) continue;
      const g = `${p.cell ?? ''}`;
      groups.set(g, [...(groups.get(g) ?? []), p]);
    }
    for (const group of groups.values()) {
      const used = new Set<string>();
      const score = (p: (typeof pending)[number]): number =>
        p.item.ch.preset === 'IntensityMasterDimmer' || /^(master )?dimmer$/i.test(p.item.ch.name)
          ? 2
          : 1;
      for (const p of [...group].sort(
        (a, b) => score(b) - score(a) || a.item.offset - b.item.offset,
      )) {
        const bumped = bumpAttribute(p.attribute, used);
        if (bumped !== p.attribute) {
          renamed.push(`${p.attribute} -> ${bumped} ("${p.item.ch.name}")`);
          p.attribute = bumped;
        }
        used.add(p.attribute);
      }
    }
    if (renamed.length > 0) {
      q.warnings.add(
        `mode "${modeName}": ${renamed.length} duplicate attribute(s) renamed: ${renamed.slice(0, 6).join(', ')}${renamed.length > 6 ? ', ...' : ''}`,
      );
    }

    const channels: ChannelDef[] = pending
      .sort((a, b) => a.item.offset - b.item.offset)
      .map((p) => {
        const ch = p.item.ch;
        const def: ChannelDef = {
          offset: p.item.offset,
          attribute: p.attribute,
          resolution: p.resolution,
          default: Math.min(1, (ch.defaultValue ?? 0) / 255),
        };
        if (p.cell !== undefined) def.cell = p.cell;
        def.name = truncate(cleanText(ch.name), 200);
        if (q.groupOf(ch) === 'Intensity') def.precedence = 'HTP';
        const caps = q.capabilities(ch, p.resolution / 8);
        if (caps) def.capabilities = caps;
        return def;
      });

    if (children(modeNode, 'Physical').length > 0) {
      q.warnings.add(`mode "${modeName}": mode-specific physical overrides are not represented`);
    }
    const mode: FixtureMode = {
      id: ids.mode(modeIndex, modeName),
      name: truncate(cleanText(modeName), 200),
      footprint,
      channels,
    };
    if (cells.length > 0) mode.cells = cells;
    modes.push(mode);
  });
  if (modes.length === 0) throw new ImportError('QLC+ definition has no usable modes');

  const profile: FixtureProfile = {
    id: ids.profile(),
    manufacturer: truncate(manufacturer, 200),
    model: truncate(model, 200),
    shortName: truncate(model, 32),
    revision: '1',
    source: 'qlcplus',
    sourceRef: `${manufacturer}/${model}`.slice(0, 200),
    modes,
  };

  // physical
  const physical: NonNullable<FixtureProfile['physical']> = {};
  const weight = numAttr(child(physicalNode, 'Dimensions'), 'Weight');
  if (weight && weight > 0) physical.weightKg = weight;
  const power = numAttr(child(physicalNode, 'Technical'), 'PowerConsumption');
  if (power && power > 0) physical.powerW = power;
  const lens = child(physicalNode, 'Lens');
  const dMin = numAttr(lens, 'DegreesMin');
  const dMax = numAttr(lens, 'DegreesMax');
  if (dMin !== undefined && dMax !== undefined && dMin > 0 && dMax > 0) {
    physical.beamAngleDeg = [Math.min(dMin, dMax), Math.max(dMin, dMax)];
  }
  const focus = child(physicalNode, 'Focus');
  const panMax = numAttr(focus, 'PanMax');
  const tiltMax = numAttr(focus, 'TiltMax');
  if (panMax && panMax > 0) physical.panRangeDeg = panMax;
  if (tiltMax && tiltMax > 0) physical.tiltRangeDeg = tiltMax;
  if (Object.keys(physical).length > 0) profile.physical = physical;

  // emitters
  const emitters = new Map<string, Emitter>();
  for (const mode of modes) {
    for (const c of mode.channels) {
      const m = /^ColorAdd_(R|G|B|C|M|Y|A|W|WW|CW|UV|L|I)$/.exec(c.attribute);
      if (!m?.[1]) continue;
      const key = colorKey(m[1]);
      const comp = key ? COLOR_COMPONENTS[key] : undefined;
      if (key && comp && !emitters.has(key)) {
        emitters.set(key, { name: comp.name, attribute: comp.additive, color: comp.hex });
      }
    }
  }
  if (emitters.size > 0) profile.emitters = [...emitters.values()];
  if (q.wheels.length > 0) profile.wheels = q.wheels;

  const checked = fixtureProfileSchema.safeParse(profile);
  if (!checked.success) {
    throw new ImportError(`converted profile is invalid: ${formatIssues(checked.error)}`);
  }
  const category = TYPE_CATEGORY[type];
  return {
    profile: checked.data,
    warnings: q.warnings.list,
    categories: category ? [category] : type ? [type] : [],
  };
}
