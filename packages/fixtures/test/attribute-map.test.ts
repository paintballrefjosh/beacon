import { describe, expect, it } from 'vitest';
import {
  IdSource,
  bumpAttribute,
  categoryOf,
  customAttribute,
  isStandardGdtfAttribute,
  isValidAttributeName,
  sanitizeAttributeName,
  stableId,
} from '../src/index.js';

describe('shared attribute mapping', () => {
  it('knows the standard GDTF names including indexed forms', () => {
    for (const name of [
      'Dimmer',
      'Pan',
      'ColorAdd_R',
      'ColorAdd_UV',
      'Gobo2Pos',
      'Shutter1Strobe',
      'Effects12Rate',
    ]) {
      expect(isStandardGdtfAttribute(name), name).toBe(true);
    }
    for (const name of ['FanSpeed', 'Control_Foo', 'Red', 'ColorTemperature']) {
      expect(isStandardGdtfAttribute(name), name).toBe(false);
    }
  });

  it('turns unknown names into Control_ attributes in the Control category', () => {
    expect(customAttribute('Fan Speed')).toBe('Control_FanSpeed');
    expect(customAttribute('Überhitzung / Lüfter')).toBe('Control_UberhitzungLufter');
    expect(customAttribute('***', 'Channel')).toBe('Control_Channel');
    expect(categoryOf('Control_FanSpeed')).toBe('Control');
    expect(isValidAttributeName(customAttribute('x'.repeat(200)))).toBe(true);
  });

  it('sanitizes names', () => {
    expect(sanitizeAttributeName('pan fine')).toBe('PanFine');
    expect(sanitizeAttributeName('  ')).toBe('');
  });

  it('bumps duplicate attributes', () => {
    expect(bumpAttribute('Dimmer', new Set())).toBe('Dimmer');
    expect(bumpAttribute('Dimmer', new Set(['Dimmer']))).toBe('Dimmer2');
    expect(bumpAttribute('Effects1Rate', new Set(['Effects1Rate']))).toBe('Effects2Rate');
    expect(bumpAttribute('Effects1', new Set(['Effects1', 'Effects2']))).toBe('Effects3');
  });
});

describe('ids', () => {
  it('stableId is deterministic and UUID-shaped', () => {
    expect(stableId('a')).toBe(stableId('a'));
    expect(stableId('a')).not.toBe(stableId('b'));
    expect(stableId('a')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('IdSource derives mode ids from the seed', () => {
    const a = new IdSource('seed');
    const b = new IdSource('seed');
    expect(a.profile()).toBe(b.profile());
    expect(a.mode(0, 'Std')).toBe(b.mode(0, 'Std'));
    expect(a.mode(0, 'Std')).not.toBe(a.mode(1, 'Std'));
    expect(new IdSource().profile()).not.toBe(new IdSource().profile());
  });
});
