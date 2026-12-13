import { DEFAULT_OUTPUT_UNIVERSE_COUNT, outputConfigSchema } from '@beacon/core';
import type { OutputConfig, OutputTarget, UniverseOutput } from '@beacon/core';
import { newOutput } from './output-config.js';

/** How the lights are connected; `keep` changes nothing. */
export const GUIDE_OUTPUTS = ['keep', 'artnet', 'sacn', 'usb'] as const;
export type GuideOutput = (typeof GUIDE_OUTPUTS)[number];

/**
 * The output configuration for the setup guide's answer. Network protocols send universes 1-16 (or
 * the ones already configured, with their labels); a USB interface is one DMX line, universe 1, on
 * the first Enttec compatible widget found.
 */
export function guideOutputConfig(
  current: OutputConfig,
  choice: Exclude<GuideOutput, 'keep'>,
): OutputConfig {
  const entry = (universe: number, output: OutputTarget): UniverseOutput => {
    const known = current.universes.find((candidate) => candidate.universe === universe);
    return {
      keepAlive: true,
      ...known,
      universe,
      enabled: true,
      outputs: [output],
    };
  };
  const numbers =
    choice === 'usb'
      ? [1]
      : current.universes.length > 1
        ? current.universes.map((candidate) => candidate.universe)
        : Array.from({ length: DEFAULT_OUTPUT_UNIVERSE_COUNT }, (_, index) => index + 1);
  const output = (): OutputTarget =>
    choice === 'usb'
      ? { protocol: 'enttec', devicePath: '', model: 'pro', port: 1 }
      : newOutput(choice);
  return outputConfigSchema.parse({
    ...current,
    universes: numbers.map((universe) => entry(universe, output())),
  });
}
