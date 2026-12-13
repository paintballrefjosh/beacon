import { fixtureProfileSchema } from '@beacon/core';
import type { ChannelDef, FixtureMode } from '@beacon/core';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { MAX_GDTF_DESCRIPTION_BYTES } from '../src/importers/gdtf.js';
import { ImportError, cieToHex, importGdtf, importGdtfXml, parseGdtfDmx } from '../src/index.js';
import { readBytes } from './helpers.js';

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

describe('GDTF importer: moving head with wheels (hand-authored GDTF 1.2)', () => {
  const result = importGdtf(readBytes('gdtf', 'beacon-test-spot.gdtf'), { idSeed: 'spot' });
  const { profile, warnings } = result;
  const std = mode(profile.modes, 'Standard');

  it('produces a valid profile with metadata, RDM and physical data', () => {
    expect(fixtureProfileSchema.safeParse(profile).success).toBe(true);
    expect(profile).toMatchObject({
      manufacturer: 'Beacon Test Lighting',
      model: 'Test Spot 300',
      shortName: 'TSpot300',
      source: 'gdtf',
      sourceRef: '6F0B2A4E-3C1D-4E55-9A10-0123456789AB',
      rdm: { manufacturerId: 0x7ff0, modelId: 0x42 },
      physical: {
        panRangeDeg: 540,
        tiltRangeDeg: 270,
        beamAngleDeg: [8, 40],
        weightKg: 17.5,
        powerW: 420,
      },
    });
    expect(profile.modes.map((m) => [m.name, m.footprint])).toEqual([
      ['Standard', 12],
      ['Basic', 3],
    ]);
  });

  it('treats comma separated offsets as 16-bit channels (coarse first)', () => {
    expect(channel(std, 'Pan')).toMatchObject({ offset: 0, resolution: 16 });
    expect(channel(std, 'Tilt')).toMatchObject({ offset: 2, resolution: 16 });
    expect(channel(std, 'Dimmer')).toMatchObject({ offset: 8, resolution: 16, highlight: 1 });
    expect(std.channels.map((c) => [c.offset, c.attribute])).toEqual([
      [0, 'Pan'],
      [2, 'Tilt'],
      [4, 'Color1'],
      [5, 'Gobo1'],
      [6, 'Gobo1Pos'],
      [7, 'Shutter1Strobe'],
      [8, 'Dimmer'],
      [10, 'Zoom'],
      [11, 'Control_FanSpeed'],
    ]);
  });

  it('converts defaults ("x/n") into the 0..1 range', () => {
    expect(channel(std, 'Pan').default).toBeCloseTo(32768 / 65535, 10);
    expect(channel(std, 'Zoom').default).toBeCloseTo(128 / 255, 10);
    expect(channel(mode(profile.modes, 'Basic'), 'Pan').default).toBeCloseTo(128 / 255, 10);
    expect(channel(std, 'Dimmer').default).toBe(0);
  });

  it('keeps capability ranges in native resolution with physical values', () => {
    expect(channel(std, 'Pan').capabilities).toEqual([
      expect.objectContaining({
        dmxFrom: 0,
        dmxTo: 65535,
        physicalFrom: -270,
        physicalTo: 270,
        physicalUnit: 'deg',
      }),
    ]);
    expect(channel(std, 'Zoom').capabilities?.[0]).toMatchObject({
      dmxFrom: 0,
      dmxTo: 255,
      physicalFrom: 8,
      physicalTo: 40,
      physicalUnit: 'deg',
    });
    expect(channel(std, 'Shutter1Strobe').capabilities).toEqual([
      expect.objectContaining({ kind: 'open', name: 'Open', dmxFrom: 0, dmxTo: 9 }),
      expect.objectContaining({
        kind: 'strobe',
        name: 'Strobe',
        dmxFrom: 10,
        dmxTo: 249,
        physicalFrom: 1,
        physicalTo: 20,
        physicalUnit: 'Hz',
      }),
      expect.objectContaining({ kind: 'closed', name: 'Closed', dmxFrom: 250, dmxTo: 255 }),
    ]);
  });

  it('builds wheels with CIE slot colors and media references', () => {
    expect(profile.wheels).toEqual([
      {
        id: 'color-wheel-1',
        name: 'Color Wheel 1',
        kind: 'color',
        slots: [
          { name: 'Open', color: '#ffffff' },
          { name: 'Red', color: '#ff0000' },
          { name: 'Blue', color: '#0000ff' },
          { name: 'Green', color: '#00ff00' },
        ],
      },
      {
        id: 'gobo-wheel-1',
        name: 'Gobo Wheel 1',
        kind: 'gobo',
        slots: [
          { name: 'Open' },
          { name: 'Dots', mediaRef: 'wheels/gobo_dots.png', image: 'wheels/gobo_dots.png' },
          { name: 'Star', mediaRef: 'wheels/gobo_star.png', image: 'wheels/gobo_star.png' },
        ],
      },
    ]);
  });

  it('links channel sets to wheel slots (WheelSlotIndex is 1-based in GDTF)', () => {
    const caps = channel(std, 'Color1').capabilities ?? [];
    expect(
      caps.slice(0, 4).map((c) => [c.name, c.dmxFrom, c.dmxTo, c.wheelId, c.slotIndex]),
    ).toEqual([
      ['Open', 0, 15, 'color-wheel-1', 0],
      ['Red', 16, 31, 'color-wheel-1', 1],
      ['Blue', 32, 47, 'color-wheel-1', 2],
      ['Green', 48, 63, 'color-wheel-1', 3],
    ]);
    // a second channel function on the same DMX channel
    expect(caps[4]).toMatchObject({
      name: 'Color1 Spin',
      kind: 'rotation',
      dmxFrom: 64,
      dmxTo: 255,
      physicalFrom: -60,
      physicalTo: 60,
      physicalUnit: 'deg/s',
    });
    expect(channel(std, 'Gobo1').capabilities?.[2]).toMatchObject({
      name: 'Star',
      dmxFrom: 20,
      dmxTo: 255,
      wheelId: 'gobo-wheel-1',
      slotIndex: 2,
    });
  });

  it('imports emitters with CIE xy', () => {
    expect(profile.emitters).toEqual([
      { name: 'Red', color: '#ff0000', cie: { x: 0.69, y: 0.31 } },
      { name: 'Green', color: '#00ff0c', cie: { x: 0.17, y: 0.7 } },
      { name: 'Blue', color: '#0000ff', cie: { x: 0.14, y: 0.05 } },
    ]);
  });

  it('never silently drops data: warns about virtual channels and custom attributes', () => {
    expect(warnings).toEqual([
      'mode "Standard": virtual channel (ColorAdd_R, no DMX offset) skipped',
      'non-standard GDTF attribute "FanSpeed" mapped to custom attribute Control_FanSpeed (Control category)',
    ]);
  });

  it('lists archive resources that have no profile field', () => {
    const { imageFiles, ...rest } = result.resources;
    expect(rest).toEqual({
      thumbnail: 'thumb',
      wheelImages: ['wheels/gobo_dots.png', 'wheels/gobo_star.png'],
      models: ['models/3ds/Base.3ds'],
    });
    // The wheel images themselves are kept, for the profile's stored resources.
    expect(Object.keys(imageFiles ?? {}).sort()).toEqual([
      'wheels/gobo_dots.png',
      'wheels/gobo_star.png',
    ]);
  });

  it('keeps no image for a bare description.xml (no archive to take it from)', () => {
    const xml = strFromU8(
      unzipSync(readBytes('gdtf', 'beacon-test-spot.gdtf'))['description.xml']!,
    );
    const bare = importGdtfXml(xml);
    expect(JSON.stringify(bare.profile.wheels)).not.toContain('"image"');
    expect(bare.profile.wheels?.[1]?.slots[1]?.mediaRef).toBe('wheels/gobo_dots.png');
  });
});

describe('GDTF importer: pixel bar via GeometryReference and Breaks', () => {
  const { profile, warnings } = importGdtf(readBytes('gdtf', 'beacon-test-bar.gdtf'), {
    idSeed: 'bar',
  });
  const m = mode(profile.modes, 'Pixel RGB');

  it('creates one cell per geometry reference with its position', () => {
    expect(warnings).toEqual([]);
    expect(m.footprint).toBe(12);
    expect(m.cells).toEqual([
      { index: 0, name: 'Pixel 1', offset: { x: -0.15, y: 0, z: 0.02 } },
      { index: 1, name: 'Pixel 2', offset: { x: -0.05, y: 0, z: 0.02 } },
      { index: 2, name: 'Pixel 3', offset: { x: 0.05, y: 0, z: 0.02 } },
      { index: 3, name: 'Pixel 4', offset: { x: 0.15, y: 0, z: 0.02 } },
    ]);
  });

  it('places each pixel channel at the break offset of its reference', () => {
    expect(m.channels).toHaveLength(12);
    expect(channel(m, 'ColorAdd_R', 0).offset).toBe(0);
    expect(channel(m, 'ColorAdd_B', 0).offset).toBe(2);
    expect(channel(m, 'ColorAdd_R', 1).offset).toBe(3);
    expect(channel(m, 'ColorAdd_G', 2).offset).toBe(7);
    expect(channel(m, 'ColorAdd_B', 3).offset).toBe(11);
  });
});

describe('GDTF importer: real-world description (Terbly F90-WW from the OpenGDTFLibrary)', () => {
  const { profile, warnings } = importGdtf(readBytes('gdtf', 'terbly-f90-ww.gdtf'), {
    idSeed: 'terbly',
  });

  it('imports all modes with 16-bit dimmer and zoom', () => {
    expect(warnings).toEqual([]);
    expect(profile).toMatchObject({
      manufacturer: 'Terbly',
      model: 'F90-WW',
      rdm: { manufacturerId: 18259, modelId: 1299 },
      physical: { beamAngleDeg: [15, 57], powerW: 150 },
    });
    expect(profile.modes.map((m) => [m.name, m.footprint])).toEqual([
      ['6Channel', 6],
      ['3Channel', 3],
      ['2Channel', 2],
    ]);
    const six = mode(profile.modes, '6Channel');
    expect(six.channels.map((c) => [c.offset, c.attribute, c.resolution])).toEqual([
      [0, 'ColorAdd_WW', 8],
      [1, 'Dimmer', 16],
      [3, 'Zoom', 16],
      [5, 'DimmerCurve', 8],
    ]);
  });
});

describe('GDTF importer: tolerance and errors', () => {
  const legacy = `<?xml version="1.0" encoding="UTF-8"?>
<GDTF DataVersion="1.0">
  <FixtureType Name="Old Par" ShortName="" Manufacturer="" FixtureTypeID="">
    <AttributeDefinitions><Attributes><Attribute Name="Dimmer" PhysicalUnit="LuminousIntensity"/></Attributes></AttributeDefinitions>
    <Geometries><Geometry Name="Body"><Beam Name="Beam" BeamAngle="30" PowerConsumption="100"/></Geometry></Geometries>
    <DMXModes>
      <DMXMode Name="Default" Geometry="Body">
        <DMXChannels>
          <DMXChannel DMXBreak="1" Default="128/1" Geometry="Beam" Offset="1">
            <LogicalChannel Attribute="Dimmer">
              <ChannelFunction Attribute="Dimmer" DMXFrom="0/1" Name="" PhysicalFrom="0" PhysicalTo="1"/>
            </LogicalChannel>
          </DMXChannel>
          <DMXChannel DMXBreak="1" Geometry="Beam" Offset="">
            <LogicalChannel Attribute="Zoom"><ChannelFunction Attribute="Zoom" DMXFrom="0/1" Name="Zoom 1"/></LogicalChannel>
          </DMXChannel>
          <DMXChannel DMXBreak="1" Geometry="Beam" Offset="4,6">
            <LogicalChannel Attribute="Pan"><ChannelFunction Attribute="Pan" DMXFrom="0/2" Name="Pan 1"/></LogicalChannel>
          </DMXChannel>
        </DMXChannels>
      </DMXMode>
    </DMXModes>
  </FixtureType>
</GDTF>`;

  it('accepts old files (default on the channel, empty names, missing manufacturer)', () => {
    const { profile, warnings } = importGdtfXml(legacy, { idSeed: 'legacy' });
    expect(profile.manufacturer).toBe('Unknown');
    expect(profile.shortName).toBe('Old Par');
    const m = profile.modes[0];
    expect(m?.footprint).toBe(6);
    expect(channel(m as FixtureMode, 'Dimmer').default).toBeCloseTo(128 / 255, 10);
    expect(warnings).toEqual([
      'mode "Default": virtual channel (Zoom, no DMX offset) skipped',
      'mode "Default": channel Pan has non-consecutive DMX offsets 4,6; only the coarse byte is kept as 8-bit',
    ]);
    expect(channel(m as FixtureMode, 'Pan')).toMatchObject({ offset: 3, resolution: 8 });
  });

  it('rejects things that are not GDTF files', () => {
    expect(() => importGdtf(strToU8('definitely not a zip'))).toThrow(ImportError);
    const bomb = zipSync({ 'description.xml': new Uint8Array(MAX_GDTF_DESCRIPTION_BYTES + 1) });
    expect(bomb.length).toBeLessThan(100_000);
    expect(() => importGdtf(bomb)).toThrow(/too large/);
    // A header that understates the size does not get more unpacked than it says.
    const lying = new Uint8Array(bomb);
    const view = new DataView(lying.buffer);
    for (let i = 0; i + 4 <= lying.length; i++) {
      if (view.getUint32(i, true) === MAX_GDTF_DESCRIPTION_BYTES + 1) view.setUint32(i, 100, true);
    }
    expect(() => importGdtf(lying)).toThrow(ImportError);
    expect(() => importGdtf(zipSync({ 'other.txt': strToU8('x') }))).toThrow(/description\.xml/);
    expect(() => importGdtfXml('<GDTF></GDTF>')).toThrow(/FixtureType/);
    expect(() => importGdtfXml('<NotGdtf/>')).toThrow(ImportError);
  });

  it('is deterministic with an idSeed', () => {
    const a = importGdtfXml(legacy, { idSeed: 's' });
    const b = importGdtfXml(legacy, { idSeed: 's' });
    expect(a.profile.id).toBe(b.profile.id);
    expect(importGdtfXml(legacy).profile.id).not.toBe(importGdtfXml(legacy).profile.id);
  });
});

describe('GDTF helpers', () => {
  it('parses DMX values with their own resolution', () => {
    expect(parseGdtfDmx('128/1', 1)).toBe(128);
    expect(parseGdtfDmx('32768/2', 2)).toBe(32768);
    // other resolution than the channel: scale
    expect(parseGdtfDmx('128/1', 2)).toBe(Math.round((128 * 65535) / 255));
    expect(parseGdtfDmx('32768/2', 1)).toBe(128);
    // shifting ("s") keeps the bytes
    expect(parseGdtfDmx('1/1s', 2)).toBe(256);
    expect(parseGdtfDmx('7', 1)).toBe(7);
    expect(parseGdtfDmx('garbage', 1)).toBeUndefined();
    expect(parseGdtfDmx(undefined, 1)).toBeUndefined();
  });

  it('converts CIE xy to an sRGB swatch', () => {
    expect(cieToHex(0.3127, 0.329)).toBe('#ffffff');
    expect(cieToHex(0.64, 0.33)).toBe('#ff0000');
    expect(cieToHex(0.15, 0.06)).toBe('#0000ff');
  });
});

describe('GDTF importer: wheel images', () => {
  const description = (media: string): string => `<?xml version="1.0"?>
<GDTF DataVersion="1.1"><FixtureType Name="Gobo Spot" Manufacturer="Acme" FixtureTypeID="00000000-0000-0000-0000-000000000001">
  <Wheels><Wheel Name="Gobo1"><Slot Name="Open"/><Slot Name="Rings" MediaFileName="${media}"/></Wheel></Wheels>
  <DMXModes><DMXMode Name="Default" Geometry="Body"><DMXChannels>
    <DMXChannel Geometry="Body" Offset="1"><LogicalChannel Attribute="Dimmer"><ChannelFunction Attribute="Dimmer" Name="Dimmer" DMXFrom="0/1"/></LogicalChannel></DMXChannel>
    <DMXChannel Geometry="Body" Offset="2"><LogicalChannel Attribute="Gobo1"><ChannelFunction Attribute="Gobo1" Name="Gobo1" DMXFrom="0/1" Wheel="Gobo1"><ChannelSet Name="Open" DMXFrom="0/1" WheelSlotIndex="1"/><ChannelSet Name="Rings" DMXFrom="10/1" WheelSlotIndex="2"/></ChannelFunction></LogicalChannel></DMXChannel>
  </DMXChannels></DMXMode></DMXModes>
  <Geometries><Geometry Name="Body"/></Geometries>
</FixtureType></GDTF>`;

  it('keeps svg images, matches names case-insensitively and skips oversized files', () => {
    const svg = strToU8('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const zip = zipSync({
      'description.xml': strToU8(description('RINGS')),
      'wheels/rings.svg': svg,
      'wheels/huge.png': new Uint8Array(2 * 1024 * 1024),
    });
    const result = importGdtf(zip, { idSeed: 'x' });
    expect(Object.keys(result.resources.imageFiles ?? {})).toEqual(['wheels/rings.svg']);
    expect(result.profile.wheels?.[0]?.slots[1]?.image).toBe('wheels/rings.svg');
    const oversized = importGdtf(
      zipSync({
        'description.xml': strToU8(description('huge')),
        'wheels/huge.png': new Uint8Array(2 * 1024 * 1024),
      }),
      { idSeed: 'x' },
    );
    expect(oversized.resources.imageFiles).toBeUndefined();
    expect(oversized.profile.wheels?.[0]?.slots[1]?.image).toBeUndefined();
  });
});
