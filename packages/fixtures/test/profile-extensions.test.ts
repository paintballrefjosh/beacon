import { fixtureProfileSchema } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { importGdtf, importOfl, importQlcPlus } from '../src/index.js';
import { loadOfl, readBytes, readText } from './helpers.js';

describe('profile extensions: channel names, precedence, pixel group cells, resources', () => {
  it('OFL: carries the channel name and explicit precedence', () => {
    const { profile } = loadOfl('chauvet-dj', 'slim-par-64-rgba');
    const channels = profile.modes[0]?.channels ?? [];
    expect(channels.map((c) => c.name)).toEqual(['Red', 'Green', 'Blue', 'Amber']);

    const { profile: withPrecedence } = importOfl(
      {
        name: 'Test',
        categories: ['Dimmer'],
        availableChannels: {
          Master: {
            precedence: 'LTP',
            capability: { type: 'Intensity' },
          },
          Level: { capability: { type: 'Intensity' } },
        },
        modes: [{ name: 'Std', channels: ['Master', 'Level'] }],
      },
      { manufacturerKey: 'x', fixtureKey: 'test' },
    );
    expect(withPrecedence.modes[0]?.channels.map((c) => c.precedence)).toEqual(['LTP', undefined]);
  });

  it('OFL: pixel groups become cells with members and no warning', () => {
    const { profile, warnings } = importOfl(
      {
        name: 'Group Bar',
        categories: ['Pixel Bar'],
        matrix: {
          pixelCount: [4, 1, 1],
          pixelGroups: { Outer: ['1', '4'], Inner: ['2', '3'] },
        },
        templateChannels: {
          'Dimmer $pixelKey': { capability: { type: 'Intensity' } },
        },
        modes: [
          {
            name: 'Groups',
            channels: [
              {
                insert: 'matrixChannels',
                repeatFor: 'eachPixelGroup',
                channelOrder: 'perPixel',
                templateChannels: ['Dimmer $pixelKey'],
              },
            ],
          },
        ],
      },
      { manufacturerKey: 'x', fixtureKey: 'group-bar' },
    );
    expect(fixtureProfileSchema.safeParse(profile).success).toBe(true);
    const cells = profile.modes[0]?.cells ?? [];
    expect(cells.map((c) => [c.name, c.members])).toEqual([
      ['Pixel 1', undefined],
      ['Pixel 2', undefined],
      ['Pixel 3', undefined],
      ['Pixel 4', undefined],
      ['Group Outer', [0, 3]],
      ['Group Inner', [1, 2]],
    ]);
    expect(warnings.filter((w) => /virtual cell/.test(w))).toEqual([]);
    expect(profile.modes[0]?.channels.map((c) => c.cell)).toEqual([4, 5]);
  });

  it('GDTF: stores resources and a channel label', () => {
    const { profile } = importGdtf(readBytes('gdtf', 'beacon-test-spot.gdtf'), { idSeed: 'spot' });
    expect(profile.resources).toEqual({
      thumbnail: 'thumb',
      models: ['models/3ds/Base.3ds'],
      images: ['wheels/gobo_dots.png', 'wheels/gobo_star.png'],
    });
    const pan = profile.modes[0]?.channels.find((c) => c.attribute === 'Pan');
    expect(pan?.name).toBe('Pan 1');
    expect(fixtureProfileSchema.safeParse(profile).success).toBe(true);
  });

  it('GDTF: only Master Grand/Group channels claim a precedence', () => {
    const { profile } = importGdtf(readBytes('gdtf', 'beacon-test-spot.gdtf'), { idSeed: 'spot' });
    const channels = profile.modes.flatMap((m) => m.channels);
    expect(channels.filter((c) => c.precedence === 'HTP').map((c) => c.attribute)).toContain(
      'Dimmer',
    );
    expect(channels.filter((c) => c.attribute === 'Pan').every((c) => !c.precedence)).toBe(true);
    expect(channels.some((c) => c.precedence === 'LTP')).toBe(false);
  });

  it('QLC+: names every channel and marks intensity channels HTP', () => {
    const { profile } = importQlcPlus(readText('qlcplus', 'chauvet-intimidator-spot-255-irc.qxf'), {
      idSeed: 'q',
    });
    const channels = profile.modes.flatMap((m) => m.channels);
    expect(channels.every((c) => typeof c.name === 'string' && c.name.length > 0)).toBe(true);
    expect(channels.some((c) => c.precedence === 'HTP')).toBe(true);
    expect(channels.some((c) => c.precedence === 'LTP')).toBe(false);
  });
});
