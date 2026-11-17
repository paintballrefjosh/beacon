import { attributeCategory, attributeNameSchema } from '@beacon/core';
import type { AttributeCategory } from '@beacon/core';

/**
 * The one shared mapping table used by every importer.
 *
 * Importers first reduce a source channel to a *function key* (for example the OFL capability
 * type `ShutterStrobe`, the QLC+ preset `ShutterStrobeSlowFast`, or a GDTF attribute that is
 * already a GDTF name), and then look the Beacon attribute up here. Beacon attribute names are
 * GDTF 1.2 attribute names, so GDTF needs almost no mapping at all.
 */
export const FUNCTION_ATTRIBUTE = {
  intensity: 'Dimmer',
  pan: 'Pan',
  tilt: 'Tilt',
  panRotate: 'PanRotate',
  tiltRotate: 'TiltRotate',
  panTiltSpeed: 'PositionMSpeed',
  zoom: 'Zoom',
  focus: 'Focus1',
  iris: 'Iris',
  irisEffect: 'IrisStrobe',
  frost: 'Frost1',
  frostEffect: 'Frost1Ramp',
  prism: 'Prism1',
  prismRotation: 'Prism1Pos',
  shutter: 'Shutter1',
  strobe: 'Shutter1Strobe',
  strobeRate: 'StrobeRate',
  strobeDuration: 'StrobeDuration',
  effect: 'Effects1',
  effectRate: 'Effects1Rate',
  effectFade: 'Effects1Fade',
  effectAdjust: 'Effects1Adjust1',
  colorMacro: 'ColorMacro1',
  colorTemperature: 'CTC',
  cto: 'CTO',
  ctb: 'CTB',
  hue: 'HSB_Hue',
  saturation: 'HSB_Saturation',
  brightness: 'HSB_Brightness',
  fog: 'Fog1',
  haze: 'Haze1',
  fan: 'Fan1',
  lamp: 'LampControl',
  reset: 'FixtureGlobalReset',
  noFeature: 'NoFeature',
} as const;

export type FunctionKey = keyof typeof FUNCTION_ATTRIBUTE;

export interface ColorComponent {
  /** Display name. */
  name: string;
  /** Additive (emitter) attribute. */
  additive: string;
  /** Subtractive (CMY flag) attribute, for cyan/magenta/yellow only. */
  subtractive?: string;
  /** Nominal swatch colour for UI previews (not a measured value). */
  hex: string;
}

/** Colour components by canonical lower-case key (`red`, `warmwhite`, ...). */
export const COLOR_COMPONENTS: Readonly<Record<string, ColorComponent>> = {
  red: { name: 'Red', additive: 'ColorAdd_R', hex: '#ff0000' },
  green: { name: 'Green', additive: 'ColorAdd_G', hex: '#00ff00' },
  blue: { name: 'Blue', additive: 'ColorAdd_B', hex: '#0000ff' },
  cyan: { name: 'Cyan', additive: 'ColorAdd_C', subtractive: 'ColorSub_C', hex: '#00ffff' },
  magenta: {
    name: 'Magenta',
    additive: 'ColorAdd_M',
    subtractive: 'ColorSub_M',
    hex: '#ff00ff',
  },
  yellow: { name: 'Yellow', additive: 'ColorAdd_Y', subtractive: 'ColorSub_Y', hex: '#ffff00' },
  amber: { name: 'Amber', additive: 'ColorAdd_A', hex: '#ffbf00' },
  white: { name: 'White', additive: 'ColorAdd_W', hex: '#ffffff' },
  warmwhite: { name: 'Warm White', additive: 'ColorAdd_WW', hex: '#ffd9a8' },
  coldwhite: { name: 'Cold White', additive: 'ColorAdd_CW', hex: '#dce8ff' },
  uv: { name: 'UV', additive: 'ColorAdd_UV', hex: '#7f00ff' },
  lime: { name: 'Lime', additive: 'ColorAdd_L', hex: '#bfff00' },
  indigo: { name: 'Indigo', additive: 'ColorAdd_I', hex: '#4b0082' },
};

/** Canonicalize a colour name from any source (`Warm White`, `warm-white`, `WW`). */
export function colorKey(name: string): string | undefined {
  const k = name.toLowerCase().replace(/[^a-z]/g, '');
  const aliases: Record<string, string> = {
    r: 'red',
    g: 'green',
    b: 'blue',
    c: 'cyan',
    m: 'magenta',
    y: 'yellow',
    a: 'amber',
    w: 'white',
    ww: 'warmwhite',
    cw: 'coldwhite',
    warm: 'warmwhite',
    cold: 'coldwhite',
    cool: 'coldwhite',
    ultraviolet: 'uv',
    violet: 'uv',
  };
  const key = aliases[k] ?? k;
  return COLOR_COMPONENTS[key] ? key : undefined;
}

/** Attribute for a colour channel. `subtractive` only matters for cyan/magenta/yellow. */
export function colorAttribute(key: string, subtractive: boolean): string | undefined {
  const c = COLOR_COMPONENTS[key];
  if (!c) return undefined;
  return subtractive && c.subtractive ? c.subtractive : c.additive;
}

/** `Gobo` + 2 + `Pos` -> `Gobo2Pos`. */
export function indexedAttribute(base: string, index: number, suffix = ''): string {
  return `${base}${index}${suffix}`;
}

/**
 * Turn arbitrary text into an identifier-like attribute segment (`Pan fine` -> `PanFine`).
 * Returns an empty string when nothing usable remains.
 */
export function sanitizeAttributeName(raw: string): string {
  const words = raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
}

/**
 * Name for a source channel that has no GDTF equivalent: `Control_<Name>`. The `Control` prefix
 * guarantees the Control category (core's `attributeCategory`), so unrecognised channels never
 * leak into intensity / colour / position workflows.
 */
export function customAttribute(raw: string, fallback = 'Channel'): string {
  const body = sanitizeAttributeName(raw) || fallback;
  return `Control_${body}`.slice(0, 64);
}

/** True when the name satisfies core's attribute-name rules. */
export function isValidAttributeName(name: string): boolean {
  return attributeNameSchema.safeParse(name).success;
}

export function categoryOf(attribute: string): AttributeCategory {
  return attributeCategory(attribute);
}

/**
 * Produce an attribute that is not yet in `used`: increments the first number in the name
 * (`Effects1Rate` -> `Effects2Rate`), or appends `2`, `3`, ... when there is none.
 */
export function bumpAttribute(name: string, used: ReadonlySet<string>): string {
  if (!used.has(name)) return name;
  const m = /^(.*?)(\d+)(.*)$/.exec(name);
  for (let n = 2; n < 1000; n++) {
    const candidate = m ? `${m[1]}${Number(m[2]) + n - 1}${m[3]}` : `${name}${n}`;
    if (!used.has(candidate)) return candidate.slice(0, 64);
  }
  return name;
}

/** GDTF 1.2 attribute names; `(n)` / `(m)` stand for an index. */
const GDTF_ATTRIBUTE_TEMPLATES = [
  'Dimmer',
  'Pan',
  'Tilt',
  'PanRotate',
  'TiltRotate',
  'PositionEffect',
  'PositionEffectRate',
  'PositionEffectFade',
  'XYZ_X',
  'XYZ_Y',
  'XYZ_Z',
  'Rot_X',
  'Rot_Y',
  'Rot_Z',
  'Scale_X',
  'Scale_Y',
  'Scale_Z',
  'Scale_XYZ',
  'Gobo(n)',
  'Gobo(n)SelectSpin',
  'Gobo(n)SelectShake',
  'Gobo(n)SelectEffects',
  'Gobo(n)WheelIndex',
  'Gobo(n)WheelSpin',
  'Gobo(n)WheelShake',
  'Gobo(n)WheelRandom',
  'Gobo(n)WheelAudio',
  'Gobo(n)Pos',
  'Gobo(n)PosRotate',
  'Gobo(n)PosShake',
  'AnimationWheel(n)',
  'AnimationWheel(n)Audio',
  'AnimationWheel(n)Macro',
  'AnimationWheel(n)Random',
  'AnimationWheel(n)SelectEffects',
  'AnimationWheel(n)SelectShake',
  'AnimationWheel(n)SelectSpin',
  'AnimationWheel(n)Pos',
  'AnimationWheel(n)PosRotate',
  'AnimationWheel(n)PosShake',
  'AnimationSystem(n)',
  'AnimationSystem(n)Ramp',
  'AnimationSystem(n)Shake',
  'AnimationSystem(n)Audio',
  'AnimationSystem(n)Random',
  'AnimationSystem(n)Pos',
  'AnimationSystem(n)PosRotate',
  'AnimationSystem(n)PosShake',
  'AnimationSystem(n)PosRandom',
  'AnimationSystem(n)PosAudio',
  'AnimationSystem(n)Macro',
  'MediaFolder(n)',
  'MediaContent(n)',
  'ModelFolder(n)',
  'ModelContent(n)',
  'Playmode',
  'PlayBegin',
  'PlayEnd',
  'PlaySpeed',
  'ColorEffects(n)',
  'Color(n)',
  'Color(n)WheelIndex',
  'Color(n)WheelSpin',
  'Color(n)WheelRandom',
  'Color(n)WheelAudio',
  'ColorAdd_R',
  'ColorAdd_G',
  'ColorAdd_B',
  'ColorAdd_C',
  'ColorAdd_M',
  'ColorAdd_Y',
  'ColorAdd_RY',
  'ColorAdd_GY',
  'ColorAdd_GC',
  'ColorAdd_BC',
  'ColorAdd_BM',
  'ColorAdd_RM',
  'ColorAdd_W',
  'ColorAdd_WW',
  'ColorAdd_CW',
  'ColorAdd_UV',
  'ColorSub_R',
  'ColorSub_G',
  'ColorSub_B',
  'ColorSub_C',
  'ColorSub_M',
  'ColorSub_Y',
  'ColorMacro(n)',
  'ColorMacro(n)Rate',
  'CTO',
  'CTC',
  'CTB',
  'Tint',
  'HSB_Hue',
  'HSB_Saturation',
  'HSB_Brightness',
  'HSB_Quality',
  'CIE_X',
  'CIE_Y',
  'CIE_Brightness',
  'ColorRGB_Red',
  'ColorRGB_Green',
  'ColorRGB_Blue',
  'ColorRGB_Cyan',
  'ColorRGB_Magenta',
  'ColorRGB_Yellow',
  'ColorRGB_Quality',
  'VideoBoost_R',
  'VideoBoost_G',
  'VideoBoost_B',
  'VideoHueShift',
  'VideoSaturation',
  'VideoBrightness',
  'VideoContrast',
  'VideoKeyColor_R',
  'VideoKeyColor_G',
  'VideoColorKey_B',
  'VideoKeyIntensity',
  'VideoKeyTolerance',
  'StrobeDuration',
  'StrobeRate',
  'StrobeFrequency',
  'StrobeModeShutter',
  'StrobeModeStrobe',
  'StrobeModePulse',
  'StrobeModePulseOpen',
  'StrobeModePulseClose',
  'StrobeModeRandom',
  'StrobeModeRandomPulse',
  'StrobeModeRandomPulseOpen',
  'StrobeModeRandomPulseClose',
  'StrobeModeEffect',
  'Shutter(n)',
  'Shutter(n)Strobe',
  'Shutter(n)StrobePulse',
  'Shutter(n)StrobePulseClose',
  'Shutter(n)StrobePulseOpen',
  'Shutter(n)StrobeRandom',
  'Shutter(n)StrobeRandomPulse',
  'Shutter(n)StrobeRandomPulseClose',
  'Shutter(n)StrobeRandomPulseOpen',
  'Shutter(n)StrobeEffect',
  'Iris',
  'IrisStrobe',
  'IrisStrobeRandom',
  'IrisPulseClose',
  'IrisPulseOpen',
  'IrisRandomPulseClose',
  'IrisRandomPulseOpen',
  'Frost(n)',
  'Frost(n)PulseOpen',
  'Frost(n)PulseClose',
  'Frost(n)Ramp',
  'Prism(n)',
  'Prism(n)SelectSpin',
  'Prism(n)Macro',
  'Prism(n)Pos',
  'Prism(n)PosRotate',
  'Effects(n)',
  'Effects(n)Rate',
  'Effects(n)Fade',
  'Effects(n)Adjust(m)',
  'Effects(n)Pos',
  'Effects(n)PosRotate',
  'EffectsSync',
  'BeamShaper',
  'BeamShaperMacro',
  'BeamShaperPos',
  'BeamShaperPosRotate',
  'Zoom',
  'ZoomModeSpot',
  'ZoomModeBeam',
  'DigitalZoom',
  'Focus(n)',
  'Focus(n)Adjust',
  'Focus(n)Distance',
  'Control(n)',
  'DimmerMode',
  'DimmerCurve',
  'BlackoutMode',
  'LEDFrequency',
  'LEDZoneMode',
  'PixelMode',
  'PanMode',
  'TiltMode',
  'PanTiltMode',
  'PositionModes',
  'Gobo(n)WheelMode',
  'GoboWheelShortcutMode',
  'AnimationWheel(n)Mode',
  'AnimationWheelShortcutMode',
  'Color(n)Mode',
  'ColorWheelShortcutMode',
  'CyanMode',
  'MagentaMode',
  'YellowMode',
  'ColorMixMode',
  'ChromaticMode',
  'ColorCalibrationMode',
  'ColorConsistency',
  'ColorControl',
  'ColorModelMode',
  'ColorSettingsReset',
  'ColorUniformity',
  'CRIMode',
  'CustomColor',
  'UVStability',
  'WaveLengthCorrection',
  'WhiteCount',
  'StrobeMode',
  'ZoomMode',
  'FocusMode',
  'IrisMode',
  'FanMode',
  'FollowSpotMode',
  'BeamEffectIndexRotateMode',
  'IntensityMSpeed',
  'PositionMSpeed',
  'ColorMixMSpeed',
  'ColorWheelSelectMSpeed',
  'GoboWheel(n)MSpeed',
  'IrisMSpeed',
  'Prism(n)MSpeed',
  'FocusMSpeed',
  'Frost(n)MSpeed',
  'ZoomMSpeed',
  'FrameMSpeed',
  'GlobalMSpeed',
  'ReflectorAdjust',
  'FixtureGlobalReset',
  'DimmerReset',
  'ShutterReset',
  'BeamReset',
  'ColorMixReset',
  'ColorWheelReset',
  'FocusReset',
  'FrameReset',
  'GoboWheelReset',
  'IntensityReset',
  'IrisReset',
  'PositionReset',
  'PanReset',
  'TiltReset',
  'ZoomReset',
  'CTBReset',
  'CTOReset',
  'CTCReset',
  'AnimationSystemReset',
  'FixtureCalibrationReset',
  'Function',
  'LampControl',
  'DisplayIntensity',
  'DMXInput',
  'NoFeature',
  'Dummy',
  'Blower(n)',
  'Fan(n)',
  'Fog(n)',
  'Haze(n)',
  'LampPowerMode',
  'Fans',
  'Blade(n)A',
  'Blade(n)B',
  'Blade(n)Rot',
  'ShaperRot',
  'ShaperMacros',
  'ShaperMacrosSpeed',
  'BladeSoft(n)A',
  'BladeSoft(n)B',
  'KeyStone(n)A',
  'KeyStone(n)B',
  'Video',
  'VideoEffect(n)Type',
  'VideoEffect(n)Parameter(m)',
  'VideoCamera(n)',
  'FieldOfView',
  'InputSource',
  'VideoBlendMode',
  'VideoSoundVolume(n)',
] as const;

const GDTF_ATTRIBUTE_PATTERNS: readonly RegExp[] = GDTF_ATTRIBUTE_TEMPLATES.map(
  (t) => new RegExp(`^${t.replace(/\((?:n|m)\)/g, '\\d+')}$`),
);

/** True when `name` is a standard GDTF 1.2 attribute name (including indexed forms). */
export function isStandardGdtfAttribute(name: string): boolean {
  return GDTF_ATTRIBUTE_PATTERNS.some((p) => p.test(name));
}
