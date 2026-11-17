import { describe, expect, it } from 'vitest';
import {
  KNOWN_ATTRIBUTES,
  attributeCategory,
  attributeNameSchema,
  fixtureIdSchema,
  newId,
} from '../src/index.js';
import type { FixtureId } from '../src/index.js';

describe('ids', () => {
  it('newId produces UUIDv7 strings that sort by creation time', () => {
    const a = newId<FixtureId>();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(fixtureIdSchema.safeParse(a).success).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, () => newId())).size).toBe(1000);
  });

  it('rejects non-uuid ids', () => {
    expect(fixtureIdSchema.safeParse('fixture-1').success).toBe(false);
    expect(fixtureIdSchema.safeParse('').success).toBe(false);
  });
});

describe('attributes', () => {
  it('maps known attributes to categories', () => {
    expect(attributeCategory('Dimmer')).toBe('Intensity');
    for (const a of ['Pan', 'Tilt', 'PanRotate']) expect(attributeCategory(a)).toBe('Position');
    for (const a of ['ColorAdd_R', 'ColorAdd_UV', 'ColorSub_C', 'Color1', 'CTO']) {
      expect(attributeCategory(a), a).toBe('Color');
    }
    for (const a of [
      'Gobo1',
      'Gobo1Pos',
      'Prism1',
      'Iris',
      'Zoom',
      'Focus1',
      'Shutter1',
      'Shutter1Strobe',
      'Frost1',
    ]) {
      expect(attributeCategory(a), a).toBe('Beam');
    }
    for (const a of ['Control1', 'Reset', 'LampControl']) {
      expect(attributeCategory(a), a).toBe('Control');
    }
  });

  it('handles indexed and unknown names', () => {
    expect(attributeCategory('Gobo7Pos')).toBe('Beam');
    expect(attributeCategory('Color9')).toBe('Color');
    expect(attributeCategory('SomethingCustom')).toBe('Control');
  });

  it('every known attribute is a valid name with a category', () => {
    expect(new Set(KNOWN_ATTRIBUTES).size).toBe(KNOWN_ATTRIBUTES.length);
    for (const a of KNOWN_ATTRIBUTES) {
      expect(attributeNameSchema.safeParse(a).success, a).toBe(true);
      expect(attributeCategory(a)).toBeTypeOf('string');
    }
  });

  it('allows arbitrary identifier names but not junk', () => {
    expect(attributeNameSchema.safeParse('MyCustomAttr').success).toBe(true);
    expect(attributeNameSchema.safeParse('').success).toBe(false);
    expect(attributeNameSchema.safeParse('has space').success).toBe(false);
    expect(attributeNameSchema.safeParse('1abc').success).toBe(false);
  });
});
