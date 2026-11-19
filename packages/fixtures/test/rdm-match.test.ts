import { describe, expect, it } from 'vitest';
import { FixtureLibrary, importOfl, libraryEntryFor, matchRdmDevice } from '../src/index.js';
import type { LibraryIndexEntry } from '../src/index.js';

function entry(
  key: string,
  manufacturer: string,
  model: string,
  modes: LibraryIndexEntry['modes'],
  rdm?: { manufacturerId: number; modelId: number },
): LibraryIndexEntry {
  return {
    key,
    source: 'ofl',
    manufacturer,
    model,
    categories: [],
    modes,
    ...(rdm ? { rdm } : {}),
  };
}

const MOVER = entry(
  'ofl/acme/mover-300',
  'Acme Lighting',
  'Mover 300',
  [
    { name: 'Standard 16ch', footprint: 16 },
    { name: 'Extended', footprint: 22 },
    { name: 'Basic', footprint: 4 },
    { name: 'Basic Alt', footprint: 4 },
  ],
  { manufacturerId: 0x7a70, modelId: 0x42 },
);
const PAR = entry('ofl/acme/par', 'Acme Lighting', 'Par', [{ name: 'RGB', footprint: 3 }], {
  manufacturerId: 0x7a70,
  modelId: 0x43,
});
const MOVER_GDTF = {
  ...entry(
    'gdtf/acme/mover-300',
    'Acme Lighting',
    'Mover 300',
    [
      { name: 'Mode 1', footprint: 16, rdmPersonality: 1 },
      { name: 'Mode 2', footprint: 16, rdmPersonality: 2 },
    ],
    { manufacturerId: 0x7a70, modelId: 0x42 },
  ),
  source: 'gdtf' as const,
};
const NO_RDM = entry('ofl/other/spot-1000', 'Other Co', 'Spot 1000', [
  { name: '8ch', footprint: 8 },
]);

function library(...entries: LibraryIndexEntry[]): FixtureLibrary {
  return new FixtureLibrary(entries, () => Promise.reject(new Error('no loader needed')));
}

describe('matchRdmDevice', () => {
  const lib = library(MOVER, PAR, MOVER_GDTF, NO_RDM);

  it('matches by RDM manufacturer and model id', () => {
    const matches = matchRdmDevice({ manufacturerId: 0x7a70, modelId: 0x43 }, lib);
    expect(matches.map((m) => m.entry.key)).toEqual(['ofl/acme/par']);
    expect(matches[0]).toMatchObject({
      matchedBy: 'rdm-id',
      mode: { index: 0, name: 'RGB', footprint: 3, confidence: 'only-mode' },
    });
  });

  it('returns nothing for an unknown id', () => {
    expect(matchRdmDevice({ manufacturerId: 1, modelId: 1 }, lib)).toEqual([]);
    expect(matchRdmDevice({ manufacturerId: 0x7a70, modelId: 0x99 }, lib)).toEqual([]);
  });

  it('picks the mode whose name equals the personality description', () => {
    const [best] = matchRdmDevice(
      {
        manufacturerId: 0x7a70,
        modelId: 0x42,
        footprint: 22,
        personality: { current: 2, count: 4, description: 'Extended' },
      },
      lib,
    );
    expect(best?.entry.key).toBe('ofl/acme/mover-300');
    expect(best?.mode).toMatchObject({ index: 1, name: 'Extended', confidence: 'name' });
  });

  it('reads the description from the personality list when only that is available', () => {
    const [best] = matchRdmDevice(
      {
        manufacturerId: 0x7a70,
        modelId: 0x42,
        personality: {
          current: 1,
          count: 3,
          descriptions: [
            { index: 1, footprint: 16, description: 'Standard 16 ch' },
            { index: 2, footprint: 22, description: 'Extended' },
          ],
        },
      },
      lib,
    );
    expect(best?.mode).toMatchObject({ index: 0, name: 'Standard 16ch', confidence: 'name' });
  });

  it('falls back to the footprint when no description helps, and reports ambiguity', () => {
    const unique = matchRdmDevice({ manufacturerId: 0x7a70, modelId: 0x42, footprint: 16 }, lib);
    const standard = unique.find((m) => m.entry.key === 'ofl/acme/mover-300');
    expect(standard?.mode).toMatchObject({ name: 'Standard 16ch', confidence: 'footprint' });

    const ambiguous = matchRdmDevice({ manufacturerId: 0x7a70, modelId: 0x42, footprint: 4 }, lib);
    const basic = ambiguous.find((m) => m.entry.key === 'ofl/acme/mover-300');
    expect(basic?.mode).toBeUndefined();
    expect(basic?.candidateModes.map((m) => m.name)).toEqual(['Basic', 'Basic Alt']);
  });

  it('uses the OFL RDM personality index to break a footprint tie', () => {
    const matches = matchRdmDevice(
      {
        manufacturerId: 0x7a70,
        modelId: 0x42,
        footprint: 16,
        personality: { current: 2, count: 2 },
      },
      library(MOVER_GDTF),
    );
    expect(matches[0]?.mode).toMatchObject({
      index: 1,
      name: 'Mode 2',
      confidence: 'personality-index',
    });
  });

  it('puts matches with a decided mode first', () => {
    const matches = matchRdmDevice(
      {
        manufacturerId: 0x7a70,
        modelId: 0x42,
        footprint: 16,
        personality: { current: 1, count: 3, description: 'Standard 16ch' },
      },
      lib,
    );
    expect(matches.map((m) => m.entry.key)).toEqual(['ofl/acme/mover-300', 'gdtf/acme/mover-300']);
    expect(matches[0]?.mode?.confidence).toBe('name');
    expect(matches[1]?.mode?.confidence).toBe('personality-index');
  });

  it('has no mode when the footprint fits none', () => {
    const [m] = matchRdmDevice(
      { manufacturerId: 0x7a70, modelId: 0x42, footprint: 99 },
      library(MOVER),
    );
    expect(m?.mode).toBeUndefined();
    expect(m?.candidateModes).toEqual([]);
  });

  it('falls back to a text search of the labels when the ids are unknown', () => {
    const matches = matchRdmDevice(
      {
        manufacturerId: 0x1234,
        modelId: 7,
        manufacturer: 'Other Co',
        model: 'Spot 1000',
        footprint: 8,
      },
      lib,
    );
    expect(matches[0]).toMatchObject({ matchedBy: 'name', mode: { name: '8ch' } });
    expect(matchRdmDevice({ manufacturerId: 0x1234, modelId: 7 }, lib)).toEqual([]);
  });

  it('accepts what the RDM controller produces', () => {
    const device = {
      uid: '7a70:00000001',
      manufacturerId: 0x7a70,
      modelId: 0x43,
      footprint: 3,
      startAddress: 1,
      personality: { current: 1, count: 1 },
      subDevices: 0,
      sensorCount: 0,
    };
    expect(matchRdmDevice(device, lib)[0]?.entry.key).toBe('ofl/acme/par');
  });
});

describe('OFL RDM personality indexes', () => {
  const fixture = {
    name: 'Test Dimmer',
    categories: ['Dimmer'],
    meta: { authors: ['t'], createDate: '2020-01-01', lastModifyDate: '2020-01-01' },
    rdm: { modelId: 5 },
    availableChannels: {
      Dimmer: { capability: { type: 'Intensity' } },
      Strobe: { capability: { type: 'ShutterStrobe', shutterEffect: 'Strobe' } },
    },
    modes: [
      { name: 'Simple', rdmPersonalityIndex: 1, channels: ['Dimmer'] },
      { name: 'Strobing', rdmPersonalityIndex: 2, channels: ['Dimmer', 'Strobe'] },
      { name: 'No personality', channels: ['Dimmer'] },
    ],
  };

  it('are carried from the importer into the library index', () => {
    const result = importOfl(fixture, {
      manufacturerKey: 'acme',
      fixtureKey: 'test-dimmer',
      manufacturerRdmId: 0x7a70,
      idSeed: 'x',
    });
    expect(result.profile.rdm).toEqual({ manufacturerId: 0x7a70, modelId: 5 });
    expect(result.rdmPersonalities).toEqual([1, 2, undefined]);
    const indexed = libraryEntryFor(
      'ofl/acme/test-dimmer',
      result.profile,
      [],
      undefined,
      result.rdmPersonalities,
    );
    expect(indexed.modes).toEqual([
      { name: 'Simple', footprint: 1, rdmPersonality: 1 },
      { name: 'Strobing', footprint: 2, rdmPersonality: 2 },
      { name: 'No personality', footprint: 1 },
    ]);
    const matches = matchRdmDevice(
      { manufacturerId: 0x7a70, modelId: 5, footprint: 2, personality: { current: 2 } },
      library(indexed),
    );
    expect(matches[0]?.mode).toMatchObject({ name: 'Strobing' });
  });

  it('are absent when the fixture has no RDM data', () => {
    const { rdm: _rdm, ...noRdm } = fixture;
    const result = importOfl(noRdm, {
      manufacturerKey: 'acme',
      fixtureKey: 'x',
      manufacturerRdmId: 1,
    });
    expect(result.rdmPersonalities).toBeUndefined();
  });
});
