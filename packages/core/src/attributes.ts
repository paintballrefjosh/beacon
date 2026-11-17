import { z } from 'zod';

/**
 * Attribute categories group attributes for presets, timing and UI (SPEC §4.2).
 */
export const ATTRIBUTE_CATEGORIES = ['Intensity', 'Position', 'Color', 'Beam', 'Control'] as const;
export type AttributeCategory = (typeof ATTRIBUTE_CATEGORIES)[number];
export const attributeCategorySchema = z.enum(ATTRIBUTE_CATEGORIES);

/**
 * Common GDTF attribute names. Attribute names are open strings (any GDTF name, or a custom
 * one, is valid); this list gives autocomplete, UI ordering and category lookup for the
 * attributes Beacon understands natively.
 */
export const KNOWN_ATTRIBUTES = [
  // Intensity
  'Dimmer',
  // Position
  'Pan',
  'Tilt',
  'PanRotate',
  'TiltRotate',
  'PositionEffect',
  'PositionEffectRate',
  'PositionEffectFade',
  // Color (additive emitters)
  'ColorAdd_R',
  'ColorAdd_G',
  'ColorAdd_B',
  'ColorAdd_W',
  'ColorAdd_WW',
  'ColorAdd_CW',
  'ColorAdd_RY',
  'ColorAdd_GY',
  'ColorAdd_GC',
  'ColorAdd_BC',
  'ColorAdd_BM',
  'ColorAdd_RM',
  'ColorAdd_A',
  'ColorAdd_UV',
  'ColorAdd_L',
  'ColorAdd_M',
  'ColorAdd_C',
  // Color (subtractive / CMY)
  'ColorSub_C',
  'ColorSub_M',
  'ColorSub_Y',
  // Color (wheels, temperature, effects)
  'Color1',
  'Color2',
  'Color3',
  'ColorEffects1',
  'Color1WheelIndex',
  'Color1WheelSpin',
  'CTO',
  'CTC',
  'CTB',
  'Tint',
  'HSB_Hue',
  'HSB_Saturation',
  'HSB_Brightness',
  // Beam: gobos
  'Gobo1',
  'Gobo1Pos',
  'Gobo1WheelIndex',
  'Gobo1WheelSpin',
  'Gobo2',
  'Gobo2Pos',
  'Gobo2WheelIndex',
  'Gobo2WheelSpin',
  'AnimationWheel1',
  'AnimationWheel1Pos',
  // Beam: prism, iris, frost, zoom, focus, shutter
  'Prism1',
  'Prism1Pos',
  'Prism2',
  'Prism2Pos',
  'Iris',
  'IrisStrobe',
  'Frost1',
  'Frost2',
  'Zoom',
  'Focus1',
  'Focus2',
  'Focus3',
  'Shutter1',
  'Shutter1Strobe',
  'Shutter2',
  'Shutter2Strobe',
  'Blade1A',
  'Blade1B',
  'BladeRot1',
  // Control
  'Control1',
  'Control2',
  'Control3',
  'Control4',
  'Control5',
  'Control6',
  'Control7',
  'Control8',
  'Control9',
  'Control10',
  'Reset',
  'FixtureGlobalReset',
  'LampControl',
  'DisplayIntensity',
  'DimmerMode',
  'FanMode',
  'NoFeature',
] as const;

export type KnownAttributeName = (typeof KNOWN_ATTRIBUTES)[number];

/** An attribute name: a known GDTF name or any other non-empty identifier-like string. */
export type AttributeName = string;

export const attributeNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[A-Za-z][A-Za-z0-9_]*$/,
    'attribute names are identifiers (letters, digits, underscore)',
  );

/**
 * An attribute key in stored values: an attribute name, optionally scoped to one cell of a
 * multi-cell fixture with a `.N` suffix (`ColorAdd_R.3`). A bare name applies to every cell.
 */
export const attributeKeySchema = z
  .string()
  .min(1)
  .max(68)
  .regex(
    /^[A-Za-z][A-Za-z0-9_]*(\.(0|[1-9]\d{0,2}))?$/,
    'attribute keys are an attribute name with an optional ".cell" suffix',
  );
export type AttributeKey = string;

export function parseAttributeKey(key: AttributeKey): { attribute: AttributeName; cell?: number } {
  const dot = key.indexOf('.');
  if (dot < 0) return { attribute: key };
  return { attribute: key.slice(0, dot), cell: Number(key.slice(dot + 1)) };
}

export function formatAttributeKey(attribute: AttributeName, cell?: number): AttributeKey {
  return cell === undefined ? attribute : `${attribute}.${cell}`;
}

const EXACT_CATEGORY: Readonly<Record<string, AttributeCategory>> = {
  Dimmer: 'Intensity',
  Pan: 'Position',
  Tilt: 'Position',
  PanRotate: 'Position',
  TiltRotate: 'Position',
  PositionEffect: 'Position',
  PositionEffectRate: 'Position',
  PositionEffectFade: 'Position',
  CTO: 'Color',
  CTC: 'Color',
  CTB: 'Color',
  Tint: 'Color',
  Iris: 'Beam',
  IrisStrobe: 'Beam',
  Zoom: 'Beam',
  Reset: 'Control',
  FixtureGlobalReset: 'Control',
  LampControl: 'Control',
  DisplayIntensity: 'Control',
  DimmerMode: 'Control',
  FanMode: 'Control',
  NoFeature: 'Control',
};

// Ordered prefix rules for names that carry an index, e.g. Gobo3Pos, Color2, Focus2.
const PREFIX_CATEGORY: readonly (readonly [RegExp, AttributeCategory])[] = [
  [/^Dimmer/, 'Intensity'],
  [/^(Pan|Tilt|Position)/, 'Position'],
  [/^(Color|HSB_|CIE_|CRI)/, 'Color'],
  [/^(Gobo|Prism|Iris|Frost|Zoom|Focus|Shutter|Strobe|Blade|Animation|Effects|Beam|Frame)/, 'Beam'],
  [/^(Control|Macro|Reset|Lamp|Fan|Fog|Haze)/, 'Control'],
];

/**
 * Map an attribute name to its category. Unknown names fall back to `Control` so that
 * unrecognised channels never leak into intensity/colour/position workflows.
 */
export function attributeCategory(name: AttributeName): AttributeCategory {
  const exact = EXACT_CATEGORY[name];
  if (exact) return exact;
  for (const [pattern, category] of PREFIX_CATEGORY) {
    if (pattern.test(name)) return category;
  }
  return 'Control';
}
