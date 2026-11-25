import type { CompanionFeedbackDefinitions } from '@companion-module/base';
import { cuelistField, findCuelist, percentField } from './fields.js';
import { isActive, isRunning } from './store.js';
import type { BeaconStore } from './store.js';
import type { BeaconFeedbackSchemas } from './types.js';

export const COLORS = {
  white: '#ffffff',
  black: '#000000',
  /** Cuelist active. */
  green: '#0a8f3c',
  /** Cuelist running (fading). */
  amber: '#ffa000',
  /** Cuelist paused. */
  paused: '#1565c0',
  /** Blackout. */
  red: '#d32f2f',
  /** Beat flash. */
  beat: '#ffffff',
  /** Idle button background. */
  idle: '#1c1c1c',
} as const;

export interface FeedbackDeps {
  store: BeaconStore;
  /** Called when a beat feedback is evaluated, so tempo events start refreshing it. */
  beatInUse(): void;
}

export function buildFeedbackDefinitions(
  deps: FeedbackDeps,
): CompanionFeedbackDefinitions<BeaconFeedbackSchemas> {
  const { store } = deps;
  const cuelist = () => cuelistField(store);

  return {
    cuelist_active: {
      type: 'boolean',
      name: 'Cuelist: active',
      description: 'True while the cuelist is on a cue (optionally a specific cue).',
      defaultStyle: { bgcolor: COLORS.green, color: COLORS.white },
      options: [
        cuelist(),
        {
          id: 'cue',
          type: 'textinput',
          label: 'Only for cue number',
          tooltip: 'Leave empty for any cue',
          default: '',
        },
      ],
      callback: ({ options }) => {
        const info = findCuelist(store, options.cuelist);
        if (!info || !isActive(info)) return false;
        const cue = options.cue.trim();
        return cue === '' || Number(cue) === Number(info.activeCueNumber);
      },
    },
    cuelist_running: {
      type: 'boolean',
      name: 'Cuelist: running (fading)',
      description: 'True while the cuelist is fading between cues or releasing.',
      defaultStyle: { bgcolor: COLORS.amber, color: COLORS.black },
      options: [cuelist()],
      callback: ({ options }) => {
        const info = findCuelist(store, options.cuelist);
        return info !== undefined && isRunning(info);
      },
    },
    cuelist_paused: {
      type: 'boolean',
      name: 'Cuelist: paused',
      description: 'True while the cuelist is paused (its fade and timers are frozen).',
      defaultStyle: { bgcolor: COLORS.paused, color: COLORS.white },
      options: [cuelist()],
      callback: ({ options }) => findCuelist(store, options.cuelist)?.paused === true,
    },
    cuelist_has_next: {
      type: 'boolean',
      name: 'Cuelist: has a next cue',
      description: 'True when GO would play another cue.',
      defaultStyle: { bgcolor: COLORS.idle, color: COLORS.white },
      options: [cuelist()],
      callback: ({ options }) => findCuelist(store, options.cuelist)?.nextCueNumber != null,
    },
    cuelist_master_above: {
      type: 'boolean',
      name: 'Cuelist: master level at or above',
      defaultStyle: { bgcolor: COLORS.green, color: COLORS.white },
      options: [cuelist(), percentField('percent', 'Level (%)', 50)],
      callback: ({ options }) => {
        const info = findCuelist(store, options.cuelist);
        return info !== undefined && info.master * 100 >= Number(options.percent);
      },
    },
    grand_master_above: {
      type: 'boolean',
      name: 'Grand Master: level at or above',
      defaultStyle: { bgcolor: COLORS.green, color: COLORS.white },
      options: [percentField('percent', 'Level (%)', 50)],
      callback: ({ options }) => store.grandMaster * 100 >= Number(options.percent),
    },
    blackout: {
      type: 'boolean',
      name: 'Blackout on',
      defaultStyle: { bgcolor: COLORS.red, color: COLORS.white },
      options: [],
      callback: () => store.blackout,
    },
    beat: {
      type: 'boolean',
      name: 'Tempo: beat flash',
      description:
        'True for the first part of every beat. Beacon reports the beat position about ten ' +
        'times a second while a cuelist or effect is running, so keep the window wide.',
      defaultStyle: { bgcolor: COLORS.beat, color: COLORS.black },
      showInvert: false,
      options: [percentField('window', 'Flash length (% of a beat)', 30)],
      callback: ({ options }) => {
        deps.beatInUse();
        return store.beatPhase < Number(options.window) / 100;
      },
    },
    connected: {
      type: 'boolean',
      name: 'Connected to Beacon',
      description: 'True while the module is connected. Invert it to flag a lost connection.',
      defaultStyle: { bgcolor: COLORS.green, color: COLORS.white },
      options: [],
      callback: () => store.connected,
    },
    cuelist_status: {
      type: 'advanced',
      name: 'Cuelist: status colors',
      description: 'One feedback for both states: green while active, amber while fading.',
      affectedProperties: ['color', 'bgcolor'],
      options: [
        cuelist(),
        { id: 'activeColor', type: 'colorpicker', label: 'Active', default: COLORS.green },
        { id: 'runningColor', type: 'colorpicker', label: 'Running', default: COLORS.amber },
        { id: 'textColor', type: 'colorpicker', label: 'Text', default: COLORS.white },
      ],
      callback: ({ options }) => {
        const info = findCuelist(store, options.cuelist);
        if (!info) return {};
        if (isRunning(info)) return { bgcolor: options.runningColor, color: COLORS.black };
        if (isActive(info)) return { bgcolor: options.activeColor, color: options.textColor };
        return {};
      },
    },
  };
}
