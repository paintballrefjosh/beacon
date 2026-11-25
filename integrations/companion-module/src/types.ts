import type { CompanionVariableValues, InstanceTypes } from '@companion-module/base';
import type { BeaconConfig, BeaconSecrets } from './config.js';

type CuelistOption = { cuelist: number | string };
type NoOptions = Record<string, never>;

/** Option types of every action, keyed by action id. */
export type BeaconActionSchemas = {
  go: { options: CuelistOption };
  back: { options: CuelistOption };
  pause: { options: CuelistOption & { state: 'toggle' | 'pause' | 'resume' } };
  release: { options: CuelistOption };
  jump: { options: CuelistOption & { cue: string } };
  cuelist_master_set: { options: CuelistOption & { level: number } };
  cuelist_master_adjust: { options: CuelistOption & { delta: number } };
  grand_master_set: { options: { level: number } };
  grand_master_adjust: { options: { delta: number } };
  blackout: { options: { state: 'toggle' | 'on' | 'off' } };
  release_all: { options: NoOptions };
  restore_house_look: { options: NoOptions };
  tap_tempo: { options: NoOptions };
  set_bpm: { options: { bpm: number } };
  run_command: { options: { command: string; args: string } };
};

/** Option types of every feedback, keyed by feedback id. */
export type BeaconFeedbackSchemas = {
  cuelist_active: { type: 'boolean'; options: CuelistOption & { cue: string } };
  cuelist_running: { type: 'boolean'; options: CuelistOption };
  cuelist_paused: { type: 'boolean'; options: CuelistOption };
  cuelist_has_next: { type: 'boolean'; options: CuelistOption };
  cuelist_master_above: { type: 'boolean'; options: CuelistOption & { percent: number } };
  grand_master_above: { type: 'boolean'; options: { percent: number } };
  blackout: { type: 'boolean'; options: NoOptions };
  beat: { type: 'boolean'; options: { window: number } };
  connected: { type: 'boolean'; options: NoOptions };
  cuelist_status: {
    type: 'advanced';
    options: CuelistOption & { activeColor: string; runningColor: string; textColor: string };
  };
};

export type BeaconTypes = InstanceTypes & {
  config: BeaconConfig;
  secrets: BeaconSecrets;
  actions: BeaconActionSchemas;
  feedbacks: BeaconFeedbackSchemas;
  variables: CompanionVariableValues;
};

export type BeaconActionId = keyof BeaconActionSchemas;
export type BeaconFeedbackId = keyof BeaconFeedbackSchemas;
