import { fixtureProfileSchema } from '@beacon/core';
import type { ChannelDef, FixtureMode } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { ImportError, importOfl } from '../src/index.js';
import { loadOfl, readText } from './helpers.js';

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

describe('OFL importer: simple RGBA par (Chauvet DJ SlimPAR 64 RGBA)', () => {
  const { profile, warnings } = loadOfl('chauvet-dj', 'slim-par-64-rgba');

  it('produces a valid profile with metadata', () => {
    expect(fixtureProfileSchema.safeParse(profile).success).toBe(true);
    expect(profile).toMatchObject({
      manufacturer: 'Chauvet DJ',
      model: 'SlimPAR 64 RGBA',
      source: 'ofl',
      sourceRef: 'chauvet-dj/slim-par-64-rgba',
    });
    expect(profile.physical).toMatchObject({ beamAngleDeg: [14, 23], weightKg: 1.3, powerW: 30 });
    expect(profile.rdm).toBeUndefined();
  });

  it('maps colour channels to GDTF attributes in 8-bit', () => {
    const m = mode(profile.modes, '4-channel');
    expect(m.footprint).toBe(4);
    expect(m.channels.map((c) => [c.offset, c.attribute, c.resolution])).toEqual([
      [0, 'ColorAdd_R', 8],
      [1, 'ColorAdd_G', 8],
      [2, 'ColorAdd_B', 8],
      [3, 'ColorAdd_A', 8],
    ]);
  });

  it('emits emitters with the channel attribute', () => {
    expect(profile.emitters?.map((e) => [e.name, e.attribute])).toEqual([
      ['Red', 'ColorAdd_R'],
      ['Green', 'ColorAdd_G'],
      ['Blue', 'ColorAdd_B'],
      ['Amber', 'ColorAdd_A'],
    ]);
    expect(profile.emitters?.[3]?.color).toBe('#ffbf00');
  });

  it('keeps capabilities in native 8-bit resolution', () => {
    const m = mode(profile.modes, '8-channel');
    expect(m.footprint).toBe(8);
    const strobe = channel(m, 'Shutter1Strobe');
    expect(strobe.capabilities).toEqual([
      expect.objectContaining({ kind: 'other', name: 'No strobe', dmxFrom: 0, dmxTo: 15 }),
      expect.objectContaining({
        kind: 'strobe',
        name: 'Strobe',
        dmxFrom: 16,
        dmxTo: 255,
        physicalUnit: '%',
      }),
    ]);
    expect(channel(m, 'Dimmer').offset).toBe(7);
  });

  it('picks the controller default of a switching channel and warns', () => {
    expect(warnings).toEqual([
      'switching channel "Speed / Strobe" depends on "Mode"; using "Strobe" (controller default), alternatives: "Effect Speed"',
    ]);
  });
});

describe('OFL importer: moving head with wheels (Chauvet DJ Intimidator Spot 110)', () => {
  const { profile, warnings } = loadOfl('chauvet-dj', 'intimidator-spot-110');
  const m12 = mode(profile.modes, '12-channel');

  it('merges coarse and fine pan/tilt channels into 16-bit', () => {
    const pan = channel(m12, 'Pan');
    const tilt = channel(m12, 'Tilt');
    expect(pan).toMatchObject({ offset: 0, resolution: 16 });
    expect(tilt).toMatchObject({ offset: 2, resolution: 16 });
    expect(m12.channels.some((c) => c.offset === 1 || c.offset === 3)).toBe(false);
    expect(pan.capabilities?.[0]).toMatchObject({
      dmxFrom: 0,
      dmxTo: 65535,
      physicalFrom: 0,
      physicalTo: 540,
      physicalUnit: 'deg',
    });
    expect(profile.physical).toMatchObject({ panRangeDeg: 540, tiltRangeDeg: 270 });
  });

  it('is 8-bit in the short mode', () => {
    const m6 = mode(profile.modes, '6-channel');
    expect(m6.footprint).toBe(6);
    expect(channel(m6, 'Pan').resolution).toBe(8);
    expect(channel(m6, 'Tilt').resolution).toBe(8);
  });

  it('builds colour and gobo wheels with slot colours', () => {
    expect(profile.wheels?.map((w) => [w.id, w.kind, w.slots.length])).toEqual([
      ['color-wheel', 'color', 8],
      ['gobo-wheel', 'gobo', 8],
    ]);
    const color = profile.wheels?.[0];
    expect(color?.slots[0]).toEqual({ name: 'Open' });
    expect(color?.slots[1]).toEqual({ name: 'Red', color: '#ff0000' });
    expect(color?.slots[7]).toEqual({ name: 'Light Blue', color: '#00aaff' });
  });

  it('links wheel capabilities to slots and DMX ranges', () => {
    const c1 = channel(m12, 'Color1');
    expect(c1.capabilities).toHaveLength(8);
    expect(c1.capabilities?.[0]).toMatchObject({
      kind: 'open',
      dmxFrom: 0,
      dmxTo: 31,
      wheelId: 'color-wheel',
      slotIndex: 0,
    });
    expect(c1.capabilities?.[2]).toMatchObject({
      kind: 'slot',
      name: 'Green',
      dmxFrom: 64,
      dmxTo: 95,
      wheelId: 'color-wheel',
      slotIndex: 2,
    });
    expect(channel(m12, 'Gobo1').capabilities?.[7]).toMatchObject({
      name: 'Gobo 7',
      dmxFrom: 224,
      dmxTo: 255,
      wheelId: 'gobo-wheel',
      slotIndex: 7,
    });
  });

  it('maps strobe ranges with physical frequency and unnamed ranges', () => {
    const strobe = channel(m12, 'Shutter1Strobe');
    expect(strobe.capabilities?.[1]).toMatchObject({
      kind: 'strobe',
      dmxFrom: 16,
      dmxTo: 131,
      physicalFrom: 0,
      physicalTo: 23,
      physicalUnit: 'Hz',
    });
    // repeated capability names get unique ids
    const ids = strobe.capabilities?.map((c) => c.id) ?? [];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('maps unknown channels to Control_ attributes with a warning', () => {
    expect(channel(m12, 'Control_Function').offset).toBe(9);
    expect(warnings).toEqual([
      'channel "Function" (Maintenance) has no GDTF equivalent; mapped to Control_Function',
    ]);
  });

  it('is deterministic for a given idSeed and random without one', () => {
    const again = loadOfl('chauvet-dj', 'intimidator-spot-110');
    expect(again.profile.id).toBe(profile.id);
    expect(again.profile.modes.map((m) => m.id)).toEqual(profile.modes.map((m) => m.id));
    const raw = JSON.parse(readText('ofl', 'chauvet-dj', 'intimidator-spot-110.json')) as unknown;
    const opts = { manufacturerKey: 'chauvet-dj', fixtureKey: 'intimidator-spot-110' };
    expect(importOfl(raw, opts).profile.id).not.toBe(importOfl(raw, opts).profile.id);
  });
});

describe('OFL importer: pixel bar with matrix and template channels (Starway SticKolor 1210UHD)', () => {
  const { profile } = loadOfl('starway', 'stickolor-1210uhd');

  it('takes RDM ids from the fixture and the manufacturers file', () => {
    expect(profile.rdm).toEqual({ manufacturerId: 2537, modelId: 21 });
    expect(profile.manufacturer).toBe('Starway');
  });

  it('has RGBWAUV emitters', () => {
    expect(profile.emitters?.map((e) => e.attribute)).toEqual([
      'ColorAdd_R',
      'ColorAdd_G',
      'ColorAdd_B',
      'ColorAdd_W',
      'ColorAdd_A',
      'ColorAdd_UV',
    ]);
  });

  it('expands template channels per pixel into cells', () => {
    const m = mode(profile.modes, '72-channel');
    expect(m.footprint).toBe(72);
    expect(m.cells).toHaveLength(12);
    expect(m.cells?.[0]).toMatchObject({ index: 0, name: 'Pixel 1' });
    expect(m.cells?.[11]).toMatchObject({ index: 11, name: 'Pixel 12' });
    expect(m.channels).toHaveLength(72);
    expect(channel(m, 'ColorAdd_R', 0).offset).toBe(0);
    expect(channel(m, 'ColorAdd_UV', 0).offset).toBe(5);
    expect(channel(m, 'ColorAdd_R', 1).offset).toBe(6);
    expect(channel(m, 'ColorAdd_UV', 11).offset).toBe(71);
  });

  it('combines fixture-level channels with per-pixel channels', () => {
    const m = mode(profile.modes, '76-channel');
    expect(m.footprint).toBe(76);
    expect(channel(m, 'Dimmer')).toMatchObject({ offset: 0 });
    expect(channel(m, 'Shutter1Strobe').offset).toBe(1);
    expect(channel(m, 'ColorAdd_R', 0).offset).toBe(2);
    expect(channel(m, 'ColorAdd_UV', 11).offset).toBe(73);
    expect(channel(m, 'Effects1').offset).toBe(74);
    expect(channel(m, 'Effects1Rate').offset).toBe(75);
  });

  it('keeps global (all pixels) channels without a cell', () => {
    const m = mode(profile.modes, '6-channel');
    expect(m.channels.every((c) => c.cell === undefined)).toBe(true);
    expect(m.channels.map((c) => c.attribute)).toEqual([
      'ColorAdd_R',
      'ColorAdd_G',
      'ColorAdd_B',
      'ColorAdd_W',
      'ColorAdd_A',
      'ColorAdd_UV',
    ]);
  });

  it('keeps effect capability ranges including colour macros', () => {
    const m = mode(profile.modes, '10-channel');
    const fx = channel(m, 'Effects1');
    expect(fx.capabilities?.[0]).toMatchObject({ kind: 'other', dmxFrom: 0, dmxTo: 9 });
    expect(fx.capabilities?.[1]).toMatchObject({ kind: 'macro', dmxFrom: 10, dmxTo: 17 });
  });
});

describe('OFL importer: switching channels (American DJ Dotz Par)', () => {
  const { profile, warnings } = loadOfl('american-dj', 'dotz-par');

  it('uses the default sub-channel and lists the alternatives', () => {
    expect(warnings).toEqual([
      'switching channel "Program Speed / Sound Sensitivity" depends on "Programs"; using "Program Speed" (controller default), alternatives: "Sound Sensitivity"',
    ]);
    const m = mode(profile.modes, '9-channel');
    expect(channel(m, 'Effects1Rate')).toMatchObject({ offset: 6, resolution: 8 });
  });

  it('builds all modes with their footprints', () => {
    expect(profile.modes.map((m) => [m.name, m.footprint])).toEqual([
      ['3-channel', 3],
      ['4-channel', 4],
      ['5-channel', 5],
      ['9-channel', 9],
    ]);
  });

  it('keeps colour macro ranges in native resolution', () => {
    const m = mode(profile.modes, '9-channel');
    const macro = channel(m, 'ColorMacro1');
    expect(macro.capabilities?.[0]).toMatchObject({ dmxFrom: 0, dmxTo: 0 });
    expect(macro.capabilities?.[1]).toMatchObject({ kind: 'macro', dmxFrom: 1, dmxTo: 7 });
    expect(macro.capabilities?.at(-1)?.dmxTo).toBe(255);
  });
});

describe('OFL importer: errors', () => {
  it('rejects data that is not an OFL fixture', () => {
    expect(() => importOfl({ nope: true }, { manufacturerKey: 'a', fixtureKey: 'b' })).toThrow(
      ImportError,
    );
  });

  it('rejects redirect files', () => {
    expect(() =>
      importOfl(
        { redirectTo: 'chauvet-dj/other', reason: 'FixtureRenamed' },
        { manufacturerKey: 'a', fixtureKey: 'b' },
      ),
    ).toThrow(ImportError);
  });
});
