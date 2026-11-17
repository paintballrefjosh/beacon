import { fixtureProfileSchema, fixtureSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfile, FixtureProfileId } from '@beacon/core';

export function makeProfile(attributes: string[] = ['Dimmer', 'ColorAdd_R']): FixtureProfile {
  return fixtureProfileSchema.parse({
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model: attributes.includes('Pan') ? 'Spot' : 'Par',
    shortName: 'Fx',
    source: 'user',
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: 'Standard',
        footprint: attributes.length,
        channels: attributes.map((attribute, offset) => ({ offset, attribute })),
      },
    ],
  });
}

export function makeFixture(
  profile: FixtureProfile,
  number: number,
  overrides: Record<string, unknown> = {},
): Fixture {
  return fixtureSchema.parse({
    id: newId(),
    number,
    name: `Fixture ${number}`,
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    position: { x: number, y: 2, z: 5 },
    ...overrides,
  });
}
