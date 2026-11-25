import {
  cuelistBack,
  cuelistGo,
  cuelistJump,
  cuelistPause,
  cuelistRelease,
  cuelistReleaseAll,
  cuelistSetMaster,
  masterBlackoutToggle,
  masterGrandSet,
  playbackRestoreHouseLook,
  tempoSet,
  tempoTap,
} from '@beacon/core';
import type { AnyCommandDefinition, CommandRawInput } from '@beacon/core';
import type { CompanionActionDefinitions } from '@companion-module/base';
import type { CommandChoice } from './commands.js';
import { cuelistField, percentField, resolveCuelist, toNumber } from './fields.js';
import type { BeaconStore } from './store.js';
import type { BeaconActionSchemas } from './types.js';

export interface ActionDeps {
  store: BeaconStore;
  /** Run a Beacon command; rejects with a readable error. */
  run(name: string, input: unknown): Promise<unknown>;
  /** The commands the token may run (for the "Run command" action). */
  commands(): CommandChoice[];
}

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** Parse the JSON arguments of the "Run command" action. */
export function parseCommandArgs(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') return {};
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (error) {
    throw new Error(
      `Arguments must be valid JSON, for example {"cuelistId": "..."} (${
        error instanceof Error ? error.message : String(error)
      })`,
      { cause: error },
    );
  }
}

/**
 * Companion action definitions. Names and descriptions come from the command definitions in
 * `@beacon/core`; each action runs the matching command with typed input.
 */
export function buildActionDefinitions(
  deps: ActionDeps,
): CompanionActionDefinitions<BeaconActionSchemas> {
  const { store } = deps;
  const call = <D extends AnyCommandDefinition>(def: D, input: CommandRawInput<D>) =>
    deps.run(def.name, input);
  const cuelist = () => cuelistField(store);

  return {
    go: {
      name: `Cuelist: ${cuelistGo.title}`,
      description: cuelistGo.description,
      options: [cuelist()],
      callback: async ({ options }) => {
        const list = resolveCuelist(store, options.cuelist);
        await call(cuelistGo, { cuelistId: list.cuelistId });
      },
    },
    back: {
      name: `Cuelist: ${cuelistBack.title}`,
      description: cuelistBack.description,
      options: [cuelist()],
      callback: async ({ options }) => {
        const list = resolveCuelist(store, options.cuelist);
        await call(cuelistBack, { cuelistId: list.cuelistId });
      },
    },
    pause: {
      name: `Cuelist: ${cuelistPause.title}`,
      description: cuelistPause.description,
      options: [
        cuelist(),
        {
          id: 'state',
          type: 'dropdown',
          label: 'Pause',
          choices: [
            { id: 'toggle', label: 'Pause / resume (toggle)' },
            { id: 'pause', label: 'Pause' },
            { id: 'resume', label: 'Resume' },
          ],
          default: 'toggle',
        },
      ],
      callback: async ({ options }) => {
        const list = resolveCuelist(store, options.cuelist);
        await call(
          cuelistPause,
          options.state === 'toggle'
            ? { cuelistId: list.cuelistId }
            : { cuelistId: list.cuelistId, paused: options.state === 'pause' },
        );
      },
    },
    release: {
      name: `Cuelist: ${cuelistRelease.title}`,
      description: cuelistRelease.description,
      options: [cuelist()],
      callback: async ({ options }) => {
        const list = resolveCuelist(store, options.cuelist);
        await call(cuelistRelease, { cuelistId: list.cuelistId });
      },
    },
    jump: {
      name: `Cuelist: ${cuelistJump.title}`,
      description: cuelistJump.description,
      options: [
        cuelist(),
        {
          id: 'cue',
          type: 'textinput',
          label: 'Cue number',
          tooltip: 'For example 5 or 5.5',
          default: '1',
          regex: '/^\\d+(\\.\\d{1,2})?$/',
        },
      ],
      callback: async ({ options }) => {
        const list = resolveCuelist(store, options.cuelist);
        await call(cuelistJump, { cuelistId: list.cuelistId, cueNumber: options.cue.trim() });
      },
    },
    cuelist_master_set: {
      name: 'Cuelist: Set master level',
      description: cuelistSetMaster.description,
      options: [cuelist(), percentField('level', 'Level (%)', 100)],
      callback: async ({ options }) => {
        const list = resolveCuelist(store, options.cuelist);
        const level = round3(clamp01(toNumber(options.level, 'Level') / 100));
        await setCuelistMaster(list.cuelistId, level);
      },
    },
    cuelist_master_adjust: {
      name: 'Cuelist: Change master level (+/-)',
      description: `${cuelistSetMaster.description} Adds the change to the current level: use it on encoders and rotary buttons.`,
      options: [cuelist(), percentField('delta', 'Change (%)', 5, -100)],
      callback: async ({ options }) => {
        const list = resolveCuelist(store, options.cuelist);
        const delta = toNumber(options.delta, 'Change') / 100;
        await setCuelistMaster(list.cuelistId, round3(clamp01(list.master + delta)));
      },
    },
    grand_master_set: {
      name: 'Grand Master: Set level',
      description: masterGrandSet.description,
      options: [percentField('level', 'Level (%)', 100)],
      callback: async ({ options }) => {
        await setGrandMaster(round3(clamp01(toNumber(options.level, 'Level') / 100)));
      },
    },
    grand_master_adjust: {
      name: 'Grand Master: Change level (+/-)',
      description: `${masterGrandSet.description} Adds the change to the current level: use it on encoders and rotary buttons.`,
      options: [percentField('delta', 'Change (%)', 5, -100)],
      callback: async ({ options }) => {
        const delta = toNumber(options.delta, 'Change') / 100;
        await setGrandMaster(round3(clamp01(store.grandMaster + delta)));
      },
    },
    blackout: {
      name: 'Blackout',
      description: masterBlackoutToggle.description,
      options: [
        {
          id: 'state',
          type: 'dropdown',
          label: 'Blackout',
          choices: [
            { id: 'toggle', label: 'Toggle' },
            { id: 'on', label: 'On' },
            { id: 'off', label: 'Off' },
          ],
          default: 'toggle',
        },
      ],
      callback: async ({ options }) => {
        await call(
          masterBlackoutToggle,
          options.state === 'toggle' ? {} : { on: options.state === 'on' },
        );
      },
    },
    release_all: {
      name: cuelistReleaseAll.title,
      description: cuelistReleaseAll.description,
      options: [],
      callback: async () => {
        await call(cuelistReleaseAll, {});
      },
    },
    restore_house_look: {
      name: playbackRestoreHouseLook.title,
      description: playbackRestoreHouseLook.description,
      options: [],
      callback: async () => {
        await call(playbackRestoreHouseLook, {});
      },
    },
    tap_tempo: {
      name: tempoTap.title,
      description: tempoTap.description,
      options: [],
      callback: async () => {
        await call(tempoTap, {});
      },
    },
    set_bpm: {
      name: tempoSet.title,
      description: tempoSet.description,
      options: [
        {
          id: 'bpm',
          type: 'number',
          label: 'BPM',
          default: 120,
          min: 20,
          max: 300,
          step: 1,
          clampValues: true,
        },
      ],
      callback: async ({ options }) => {
        await call(tempoSet, { bpm: toNumber(options.bpm, 'BPM') });
      },
    },
    run_command: {
      name: 'Advanced: Run command',
      description:
        'Run any Beacon command the API token is allowed to run, with JSON arguments. ' +
        'Commands are listed by name with their arguments (a trailing ? means optional).',
      options: [
        {
          id: 'command',
          type: 'dropdown',
          label: 'Command',
          choices: deps.commands(),
          default: deps.commands()[0]?.id ?? 'cuelist.releaseAll',
          allowCustom: true,
          minChoicesForSearch: 0,
        },
        {
          id: 'args',
          type: 'textinput',
          label: 'Arguments (JSON)',
          tooltip: 'A JSON object, for example {"level": 0.5}. Leave empty for none.',
          default: '{}',
          useVariables: true,
        },
      ],
      callback: async ({ options }) => {
        const name = options.command.trim();
        if (name === '') throw new Error('Choose a command to run');
        await deps.run(name, parseCommandArgs(options.args));
      },
    },
  };

  /** Set a cuelist master; the local copy is updated first so quick encoder turns add up. */
  async function setCuelistMaster(cuelistId: string, level: number): Promise<void> {
    const previous = store.byId(cuelistId)?.master;
    store.setCuelistMaster(cuelistId, level);
    try {
      await call(cuelistSetMaster, { cuelistId, level });
    } catch (error) {
      if (previous !== undefined) store.setCuelistMaster(cuelistId, previous);
      throw error;
    }
  }

  async function setGrandMaster(level: number): Promise<void> {
    const previous = store.grandMaster;
    store.setGrandMaster(level);
    try {
      await call(masterGrandSet, { level });
    } catch (error) {
      store.setGrandMaster(previous);
      throw error;
    }
  }
}
