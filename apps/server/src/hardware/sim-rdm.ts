import { fixtureProfileSchema } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { SimulatedRdmLine } from '@beacon/protocols';
import type { SimulatedDeviceConfig } from '@beacon/protocols';

/**
 * Hardware-free RDM for development and end-to-end tests (`BEACON_SIM_RDM=<n>`): one simulated
 * DMX line on universe 1 with `n` responders cycling through the profiles below. The profiles
 * are also offered by the fixture library while the simulator is on (source `beacon`, key
 * `sim/...`), so auto-match and "patch from RDM" work without the bundled library.
 *
 * Devices carry the RDM manufacturer id 0x7ff0 (the ESTA prototyping range) and these model ids.
 */
export const SIM_MANUFACTURER_ID = 0x7ff0;

interface SimModel {
  modelId: number;
  manufacturer: string;
  model: string;
  shortName: string;
  profileId: string;
  modes: { id: string; name: string; footprint: number; attributes: string[] }[];
  /** 1-based personality a fresh device starts in. */
  personality: number;
  sensors?: boolean;
  lampHours?: number;
}

const rgbw = ['ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B', 'ColorAdd_W'];

const MODELS: readonly SimModel[] = [
  {
    modelId: 0x0101,
    manufacturer: 'Beacon Sim',
    model: 'RGBW Par',
    shortName: 'Sim Par',
    profileId: '0193b1a0-0000-7000-8000-00000000a101',
    modes: [
      {
        id: '0193b1a0-0000-7000-8000-00000000a111',
        name: '4 channel',
        footprint: 4,
        attributes: rgbw,
      },
      {
        id: '0193b1a0-0000-7000-8000-00000000a112',
        name: '8 channel',
        footprint: 8,
        attributes: ['Dimmer', ...rgbw],
      },
    ],
    personality: 1,
    sensors: true,
  },
  {
    modelId: 0x0102,
    manufacturer: 'Beacon Sim',
    model: 'Spot 16',
    shortName: 'Sim Spot',
    profileId: '0193b1a0-0000-7000-8000-00000000a102',
    modes: [
      {
        id: '0193b1a0-0000-7000-8000-00000000a121',
        name: '16 channel',
        footprint: 16,
        attributes: ['Pan', 'Tilt', 'Dimmer'],
      },
    ],
    personality: 1,
    sensors: true,
    lampHours: 412,
  },
  {
    modelId: 0x0103,
    manufacturer: 'Beacon Sim',
    model: 'LED Wash',
    shortName: 'Sim Wash',
    profileId: '0193b1a0-0000-7000-8000-00000000a103',
    modes: [
      {
        id: '0193b1a0-0000-7000-8000-00000000a131',
        name: '7 channel',
        footprint: 7,
        attributes: ['Dimmer', ...rgbw],
      },
      {
        id: '0193b1a0-0000-7000-8000-00000000a132',
        name: '14 channel',
        footprint: 14,
        attributes: ['Dimmer', ...rgbw],
      },
    ],
    personality: 2,
  },
  {
    modelId: 0x0104,
    manufacturer: 'Beacon Sim',
    model: 'Dimmer Pack',
    shortName: 'Sim Dimmer',
    profileId: '0193b1a0-0000-7000-8000-00000000a104',
    modes: [
      {
        id: '0193b1a0-0000-7000-8000-00000000a141',
        name: '1 channel',
        footprint: 1,
        attributes: ['Dimmer'],
      },
    ],
    personality: 1,
  },
];

function profileOf(model: SimModel): FixtureProfile {
  return fixtureProfileSchema.parse({
    id: model.profileId,
    manufacturer: model.manufacturer,
    model: model.model,
    shortName: model.shortName,
    source: 'beacon',
    sourceRef: `sim/${model.modelId}`,
    rdm: { manufacturerId: SIM_MANUFACTURER_ID, modelId: model.modelId },
    modes: model.modes.map((mode) => ({
      id: mode.id,
      name: mode.name,
      footprint: mode.footprint,
      channels: mode.attributes.map((attribute, offset) => ({ offset, attribute })),
    })),
  });
}

/** The fixture profiles the simulated devices match (added to the library while simulating). */
export function simulatedProfiles(): FixtureProfile[] {
  return MODELS.map(profileOf);
}

/** Library personality numbers (1-based RDM personality = mode order). */
export function simulatedRdmPersonalities(profile: FixtureProfile): number[] {
  return profile.modes.map((_, i) => i + 1);
}

/** `count` responders on one line, addressed one after another from DMX address 1. */
export function createSimulatedLine(count: number): SimulatedRdmLine {
  const devices: SimulatedDeviceConfig[] = [];
  let address = 1;
  for (let i = 0; i < count; i++) {
    const model = MODELS[i % MODELS.length] as SimModel;
    const personality = model.personality;
    const footprint = model.modes[personality - 1]?.footprint ?? 1;
    if (address + footprint > 513) address = 1;
    devices.push({
      uid: `${SIM_MANUFACTURER_ID.toString(16)}:${(0xa000 + i + 1).toString(16).padStart(8, '0')}`,
      modelId: model.modelId,
      manufacturerLabel: model.manufacturer,
      modelDescription: model.model,
      label: `${model.shortName} ${i + 1}`,
      softwareVersionLabel: '1.2.0',
      personalities: model.modes.map((mode) => ({
        footprint: mode.footprint,
        description: mode.name,
      })),
      personality,
      startAddress: address,
      ...(model.lampHours !== undefined ? { lampHours: model.lampHours } : {}),
      ...(model.sensors
        ? {
            sensors: [
              { description: 'Temperature', value: 38, rangeMin: 0, rangeMax: 100 },
              { description: 'Fan speed', type: 0x0b, unit: 0x08, value: 40 },
            ],
          }
        : {}),
    });
    address += footprint;
  }
  return new SimulatedRdmLine(devices);
}
