import { fixtureProfileSchema } from '@beacon/core';
import type { ChannelDef, FixtureMode } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { ImportError, importQlcPlus } from '../src/index.js';
import { readText } from './helpers.js';

function mode(modes: FixtureMode[], name: string): FixtureMode {
  const m = modes.find((x) => x.name === name);
  if (!m) throw new Error(`mode ${name} not found`);
  return m;
}

function channel(m: FixtureMode, attribute: string, cell?: number): ChannelDef {
  const c = m.channels.find((x) => x.attribute === attribute && x.cell === cell);
  if (!c) throw new Error(`channel ${attribute} (cell ${String(cell)}) not found in ${m.name}`);
  return c;
}

const load = (file: string) => importQlcPlus(readText('qlcplus', file), { idSeed: `qlc/${file}` });

describe('QLC+ importer: RGB par (Chauvet COREpar 40 USB)', () => {
  const { profile, warnings, categories } = load('chauvet-corepar-40-usb.qxf');

  it('reads metadata, physical data and emitters', () => {
    expect(fixtureProfileSchema.safeParse(profile).success).toBe(true);
    expect(profile).toMatchObject({
      manufacturer: 'Chauvet',
      model: 'COREpar 40 USB',
      source: 'qlcplus',
      sourceRef: 'Chauvet/COREpar 40 USB',
      physical: { beamAngleDeg: [20, 40], weightKg: 1.6, powerW: 47 },
    });
    expect(categories).toEqual(['Color Changer']);
    expect(profile.emitters?.map((e) => [e.name, e.attribute])).toEqual([
      ['Red', 'ColorAdd_R'],
      ['Green', 'ColorAdd_G'],
      ['Blue', 'ColorAdd_B'],
    ]);
  });

  it('maps preset/group channels per mode in the QLC+ channel order', () => {
    const m8 = mode(profile.modes, '8-Channel');
    expect(m8.footprint).toBe(8);
    expect(m8.channels.map((c) => [c.offset, c.attribute, c.resolution])).toEqual([
      [0, 'ColorAdd_R', 8],
      [1, 'ColorAdd_G', 8],
      [2, 'ColorAdd_B', 8],
      [3, 'ColorMacro1', 8],
      [4, 'Control_StrobeSpeedSoundSensivity', 8],
      [5, 'Effects1', 8],
      [6, 'Dimmer', 8],
      [7, 'Control_DimmerSpeed', 8],
    ]);
    const m3 = mode(profile.modes, '3-Channel');
    expect(m3.footprint).toBe(3);
    expect(m3.channels).toHaveLength(3);
  });

  it('keeps capability ranges', () => {
    const m8 = mode(profile.modes, '8-Channel');
    const macro = channel(m8, 'ColorMacro1');
    expect(macro.capabilities).toHaveLength(2);
    expect(macro.capabilities?.[0]).toMatchObject({ dmxFrom: 0 });
    expect(macro.capabilities?.at(-1)).toMatchObject({ dmxTo: 255 });
    const effects = channel(m8, 'Effects1');
    expect(effects.capabilities).toHaveLength(8);
    // ranges are contiguous, ascending and cover 0..255
    const caps = effects.capabilities ?? [];
    expect(caps[0]?.dmxFrom).toBe(0);
    expect(caps.at(-1)?.dmxTo).toBe(255);
    for (let i = 1; i < caps.length; i++) {
      expect(caps[i]?.dmxFrom).toBeGreaterThan(caps[i - 1]?.dmxTo ?? 0);
    }
  });

  it('warns about channels without a GDTF equivalent instead of dropping them', () => {
    expect(warnings).toEqual([
      'channel "Strobe/Speed/Sound Sensivity" has no GDTF equivalent; mapped to Control_StrobeSpeedSoundSensivity',
      'channel "Dimmer Speed" has no GDTF equivalent; mapped to Control_DimmerSpeed',
    ]);
  });
});

describe('QLC+ importer: pixel bar with heads (Chauvet ColorBand Pix IP)', () => {
  const { profile, warnings, categories } = load('chauvet-colorband-pix-ip.qxf');

  it('creates cells from heads', () => {
    expect(categories).toEqual(['Pixel Bar']);
    expect(mode(profile.modes, '3 Channel').cells).toBeUndefined();
    const six = mode(profile.modes, '6 Channel');
    expect(six.cells?.map((c) => c.index)).toEqual([0, 1]);
    expect(six.footprint).toBe(6);
    expect(channel(six, 'ColorAdd_R', 0).offset).toBe(0);
    expect(channel(six, 'ColorAdd_B', 0).offset).toBe(2);
    expect(channel(six, 'ColorAdd_R', 1).offset).toBe(3);
    expect(channel(six, 'ColorAdd_B', 1).offset).toBe(5);
  });

  it('handles 12 pixels', () => {
    const m = mode(profile.modes, '36 Channel');
    expect(m.cells).toHaveLength(12);
    expect(m.footprint).toBe(36);
    expect(channel(m, 'ColorAdd_G', 11).offset).toBe(34);
  });

  it('renames duplicate attributes of non-pixel channels with a warning', () => {
    const m = mode(profile.modes, '7 Channel');
    expect(m.channels.map((c) => c.attribute)).toEqual([
      'ColorAdd_R',
      'ColorAdd_G',
      'ColorAdd_B',
      'ColorMacro1',
      'StrobeRate',
      'ColorMacro2',
      'Dimmer',
    ]);
    expect(warnings).toEqual([
      'mode "7 Channel": 1 duplicate attribute(s) renamed: ColorMacro1 -> ColorMacro2 ("RGB Mode")',
    ]);
  });
});

describe('QLC+ importer: moving head with wheels (Chauvet Intimidator Spot 255 IRC)', () => {
  const { profile, warnings } = load('chauvet-intimidator-spot-255-irc.qxf');
  const m13 = mode(profile.modes, '13 Channel');

  it('pairs coarse/fine channels into 16-bit', () => {
    expect(m13.footprint).toBe(13);
    expect(channel(m13, 'Pan')).toMatchObject({ offset: 0, resolution: 16 });
    expect(channel(m13, 'Tilt')).toMatchObject({ offset: 2, resolution: 16 });
    expect(m13.channels.some((c) => c.offset === 1 || c.offset === 3)).toBe(false);
    const m8 = mode(profile.modes, '8 Channel');
    expect(channel(m8, 'Pan').resolution).toBe(8);
    expect(profile.physical).toMatchObject({ panRangeDeg: 540, tiltRangeDeg: 270 });
  });

  it('builds wheels from capability colours and resources', () => {
    const color = profile.wheels?.find((w) => w.kind === 'color');
    const gobo = profile.wheels?.find((w) => w.kind === 'gobo');
    expect(color?.slots.slice(0, 3)).toEqual([
      { name: 'White', color: '#ffffff' },
      { name: 'Yellow', color: '#ffc600' },
      { name: 'Pink', color: '#ce00cc' },
    ]);
    expect(gobo?.slots[0]).toEqual({ name: 'Open', mediaRef: 'Others/open.svg' });
    expect(gobo?.slots[1]).toEqual({ name: 'Gobo 1', mediaRef: 'Chauvet/gobo00014.svg' });
  });

  it('links wheel capabilities to slots', () => {
    const c1 = channel(m13, 'Color1');
    expect(c1.capabilities).toHaveLength(18);
    const color = profile.wheels?.find((w) => w.kind === 'color');
    expect(c1.capabilities?.[1]).toMatchObject({
      kind: 'slot',
      name: 'Yellow',
      wheelId: color?.id,
      slotIndex: 1,
    });
    expect(channel(m13, 'Gobo1').capabilities?.[1]?.slotIndex).toBe(1);
  });

  it('warns for split colours and for unknown channels', () => {
    expect(warnings).toEqual([
      'channel "Color Wheel": 9 split-colour slot(s) keep only their first colour as swatch',
      'channel "Special Function" has no GDTF equivalent; mapped to Control_SpecialFunction',
    ]);
  });
});

describe('QLC+ importer: errors', () => {
  it('rejects non-fixture XML', () => {
    expect(() => importQlcPlus('<Other/>')).toThrow(ImportError);
    expect(() => importQlcPlus('not xml at all <<<')).toThrow(ImportError);
  });

  it('rejects entity-expansion bombs', () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE FixtureDefinition [<!ENTITY a "aaaaaaaaaa">${'<!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">'}]><FixtureDefinition><Manufacturer>&b;</Manufacturer></FixtureDefinition>`;
    expect(() => importQlcPlus(bomb)).toThrow(ImportError);
  });
});
