import { describe, expect, it } from 'vitest';
import {
  blankProfile,
  capabilityAt,
  capabilityProblems,
  channelBytes,
  copyForEditing,
  describeIssuePath,
  fitFootprint,
  neededFootprint,
  nextCapability,
  nextChannelOffset,
  percent,
  toNative,
  validateProfile,
  withChannel,
  withNewChannel,
} from '../src/lib/profile-edit.js';
import { makeProfile } from './rig-helpers.js';

describe('number helpers', () => {
  it('formats normalized levels as percent', () => {
    expect(percent(0)).toBe('0%');
    expect(percent(0.5)).toBe('50%');
    expect(percent(1)).toBe('100%');
    expect(percent(0.004)).toBe('0.4%');
  });

  it('splits a level into coarse-first bytes for the channel resolution', () => {
    expect(channelBytes(1, 8)).toEqual([255]);
    expect(channelBytes(0, 16)).toEqual([0, 0]);
    expect(channelBytes(1, 16)).toEqual([255, 255]);
    expect(channelBytes(256 / 65535, 16)).toEqual([1, 0]);
    expect(channelBytes(1, 24)).toEqual([255, 255, 255]);
    expect(toNative(0.5, 8)).toBe(128);
  });
});

describe('blank and copied profiles', () => {
  it('starts from a valid one-channel profile', () => {
    const blank = blankProfile({ mode: 'Default', channelName: 'Dimmer' });
    expect(validateProfile(blank).ok).toBe(true);
    expect(blank.modes[0]?.channels).toHaveLength(1);
  });

  it('makes an editable copy with new ids and user ownership', () => {
    const original = { ...makeProfile(), source: 'ofl' as const, sourceRef: 'chauvet/slimpar' };
    const copy = copyForEditing(original);
    expect(copy.id).not.toBe(original.id);
    expect(copy.source).toBe('user');
    expect(copy.modes[0]?.id).not.toBe(original.modes[0]?.id);
    expect(copy.modes[0]?.channels).toEqual(original.modes[0]?.channels);
    expect(validateProfile(copy).ok).toBe(true);
  });
});

describe('channel editing', () => {
  const mode = makeProfile().modes[0]!;

  it('adds a channel at the first free offset and grows the footprint', () => {
    const next = withNewChannel(mode);
    expect(next.channels).toHaveLength(4);
    expect(next.channels[3]?.offset).toBe(3);
    expect(next.footprint).toBe(4);
  });

  it('finds gaps and room for wide channels', () => {
    const sparse = { ...mode, channels: [mode.channels[0]!, { ...mode.channels[2]!, offset: 3 }] };
    expect(nextChannelOffset(sparse)).toBe(1);
    expect(nextChannelOffset(sparse, 2)).toBe(1);
    expect(nextChannelOffset(sparse, 3)).toBe(4);
  });

  it('grows the footprint when a channel becomes 16-bit at the end', () => {
    const wider = withChannel(mode, 2, { ...mode.channels[2]!, resolution: 16 });
    expect(neededFootprint(wider)).toBe(4);
    expect(wider.footprint).toBe(4);
  });

  it('fits the footprint to the channels', () => {
    expect(fitFootprint({ ...mode, footprint: 20 }).footprint).toBe(3);
    expect(neededFootprint({ channels: [] })).toBe(1);
  });
});

describe('validation', () => {
  it('reports overlapping channels with a readable location', () => {
    const profile = makeProfile();
    const mode = profile.modes[0]!;
    const broken = {
      ...profile,
      modes: [
        {
          ...mode,
          channels: [mode.channels[0]!, { ...mode.channels[1]!, offset: 0 }, mode.channels[2]!],
        },
        profile.modes[1]!,
      ],
    };
    const result = validateProfile(broken);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const issue = result.issues.find((i) => i.message.includes('overlaps'));
    expect(issue?.path).toEqual(['modes', 0, 'channels', 1, 'offset']);
    expect(
      describeIssuePath(broken, issue!.path, {
        mode: (name) => `Mode "${name}"`,
        channel: (n) => `channel ${n}`,
        capability: (n) => `range ${n}`,
      }),
    ).toBe('Mode "3-channel" › channel 1 › offset');
  });

  it('rejects an empty name and a footprint smaller than the channels', () => {
    const profile = makeProfile();
    const result = validateProfile({
      ...profile,
      model: '',
      modes: [{ ...profile.modes[0]!, footprint: 2 }, profile.modes[1]!],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const paths = result.issues.map((i) => i.path.join('.'));
    expect(paths).toContain('model');
    expect(paths.some((p) => p.startsWith('modes.0.channels.2'))).toBe(true);
  });
});

describe('capability ranges', () => {
  const channel = makeProfile().modes[1]!.channels[4]!;

  it('finds no problems for a fully covered channel', () => {
    expect(capabilityProblems(channel)).toEqual([]);
  });

  it('reports gaps, overlaps and values beyond the resolution', () => {
    const odd = {
      ...channel,
      capabilities: [
        { id: 'a', name: 'A', kind: 'generic' as const, dmxFrom: 5, dmxTo: 20 },
        { id: 'b', name: 'B', kind: 'generic' as const, dmxFrom: 15, dmxTo: 300 },
      ],
    };
    const kinds = capabilityProblems(odd).map((p) => [p.kind, p.from, p.to]);
    expect(kinds).toContainEqual(['gap', 0, 4]);
    expect(kinds).toContainEqual(['overlap', 15, 20]);
    expect(kinds).toContainEqual(['beyond', 256, 300]);
  });

  it('continues the next range where the last one ends, with a unique id', () => {
    const next = nextCapability(
      {
        ...channel,
        capabilities: [{ id: 'range-2', name: 'x', kind: 'generic', dmxFrom: 0, dmxTo: 99 }],
      },
      'New',
    );
    expect(next).toMatchObject({ dmxFrom: 100, dmxTo: 255, name: 'New' });
    expect(next.id).not.toBe('range-2');
  });

  it('looks up the range active at a value', () => {
    expect(capabilityAt(channel, 5)?.name).toBe('Open');
    expect(capabilityAt(channel, 200)?.name).toBe('Strobe slow to fast');
    expect(capabilityAt({ ...channel, capabilities: [] }, 1)).toBeUndefined();
  });
});
