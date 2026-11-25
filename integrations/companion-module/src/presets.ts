import type {
  CompanionButtonStyleProps,
  CompanionPresetGroup,
  CompanionPresetDefinitions,
  CompanionPresetSection,
} from '@companion-module/base';
import { COLORS } from './feedbacks.js';
import { PRESET_CUELISTS, cuelistVariableId } from './variables.js';
import type { BeaconTypes } from './types.js';

export interface PresetSet {
  structure: CompanionPresetSection<BeaconTypes>[];
  presets: CompanionPresetDefinitions<BeaconTypes>;
}

const base = (text: string, bgcolor: string = COLORS.idle): CompanionButtonStyleProps => ({
  text,
  size: 'auto',
  color: COLORS.white,
  bgcolor,
});

/**
 * Ready-made buttons. `label` is the connection's label in Companion: button text refers to the
 * module's variables as `$(label:variable)`.
 */
export function buildPresets(label: string): PresetSet {
  const presets: CompanionPresetDefinitions<BeaconTypes> = {};
  const v = (name: string) => `$(${label}:${name})`;

  const cuelistGroups: CompanionPresetGroup<BeaconTypes>[] = [];
  const masterGroups: string[] = [];

  for (let n = 1; n <= PRESET_CUELISTS; n++) {
    const goId = `cuelist_${String(n)}_go`;
    const backId = `cuelist_${String(n)}_back`;
    const pauseId = `cuelist_${String(n)}_pause`;
    const releaseId = `cuelist_${String(n)}_release`;
    const masterId = `cuelist_${String(n)}_master`;
    const list = { cuelist: n };

    presets[goId] = {
      type: 'simple',
      name: `GO cuelist ${String(n)}`,
      keywords: ['go', 'cuelist', String(n)],
      style: base(`GO ${String(n)}\n${v(cuelistVariableId(n, 'active_cue_name'))}`),
      steps: [{ down: [{ actionId: 'go', options: list }], up: [] }],
      feedbacks: [
        {
          feedbackId: 'cuelist_active',
          options: { ...list, cue: '' },
          style: { bgcolor: COLORS.green, color: COLORS.white },
        },
        {
          feedbackId: 'cuelist_running',
          options: list,
          style: { bgcolor: COLORS.amber, color: COLORS.black },
        },
      ],
    };
    presets[backId] = {
      type: 'simple',
      name: `Back cuelist ${String(n)}`,
      keywords: ['back', 'cuelist', String(n)],
      style: base(`BACK ${String(n)}\n${v(cuelistVariableId(n, 'active_cue'))}`),
      steps: [{ down: [{ actionId: 'back', options: list }], up: [] }],
      feedbacks: [],
    };
    presets[pauseId] = {
      type: 'simple',
      name: `Pause cuelist ${String(n)}`,
      keywords: ['pause', 'resume', 'hold', 'cuelist', String(n)],
      style: base(`PAUSE ${String(n)}`),
      steps: [{ down: [{ actionId: 'pause', options: { ...list, state: 'toggle' } }], up: [] }],
      feedbacks: [
        {
          feedbackId: 'cuelist_paused',
          options: list,
          style: { bgcolor: COLORS.paused, color: COLORS.white },
        },
      ],
    };
    presets[releaseId] = {
      type: 'simple',
      name: `Release cuelist ${String(n)}`,
      keywords: ['release', 'cuelist', String(n)],
      style: base(`RELEASE ${String(n)}`),
      steps: [{ down: [{ actionId: 'release', options: list }], up: [] }],
      feedbacks: [],
    };
    presets[masterId] = {
      type: 'simple',
      name: `Master cuelist ${String(n)} (encoder)`,
      keywords: ['master', 'level', 'encoder', String(n)],
      style: base(`MASTER ${String(n)}\n${v(cuelistVariableId(n, 'master'))}%`),
      steps: [
        {
          down: [{ actionId: 'cuelist_master_set', options: { ...list, level: 100 } }],
          up: [],
          rotate_left: [{ actionId: 'cuelist_master_adjust', options: { ...list, delta: -5 } }],
          rotate_right: [{ actionId: 'cuelist_master_adjust', options: { ...list, delta: 5 } }],
        },
      ],
      feedbacks: [],
    };
    cuelistGroups.push({
      id: `cuelist_${String(n)}`,
      type: 'simple',
      name: `Cuelist ${String(n)}`,
      presets: [goId, backId, pauseId, releaseId, masterId],
    });
  }

  presets['blackout'] = {
    type: 'simple',
    name: 'Blackout',
    keywords: ['blackout', 'bo'],
    style: base('BLACKOUT'),
    steps: [{ down: [{ actionId: 'blackout', options: { state: 'toggle' } }], up: [] }],
    feedbacks: [
      {
        feedbackId: 'blackout',
        options: {},
        style: { bgcolor: COLORS.red, color: COLORS.white },
      },
    ],
  };
  presets['grand_master'] = {
    type: 'simple',
    name: 'Grand Master (encoder)',
    keywords: ['grand', 'master', 'level', 'encoder'],
    style: base(`GRAND\nMASTER\n${v('grand_master')}%`),
    steps: [
      {
        down: [{ actionId: 'grand_master_set', options: { level: 100 } }],
        up: [],
        rotate_left: [{ actionId: 'grand_master_adjust', options: { delta: -5 } }],
        rotate_right: [{ actionId: 'grand_master_adjust', options: { delta: 5 } }],
      },
    ],
    feedbacks: [],
  };
  presets['release_all'] = {
    type: 'simple',
    name: 'Release all',
    keywords: ['release', 'all', 'clear'],
    style: base('RELEASE\nALL'),
    steps: [{ down: [{ actionId: 'release_all', options: {} }], up: [] }],
    feedbacks: [],
  };
  presets['house_look'] = {
    type: 'simple',
    name: 'House look',
    keywords: ['house', 'look', 'panic', 'lights'],
    style: base('HOUSE\nLOOK', '#3a2a00'),
    steps: [{ down: [{ actionId: 'restore_house_look', options: {} }], up: [] }],
    feedbacks: [],
  };
  presets['tap_tempo'] = {
    type: 'simple',
    name: 'Tap tempo',
    keywords: ['tap', 'tempo', 'bpm', 'beat'],
    style: base(`TAP\n${v('bpm')} BPM`),
    steps: [{ down: [{ actionId: 'tap_tempo', options: {} }], up: [] }],
    feedbacks: [
      {
        feedbackId: 'beat',
        options: { window: 30 },
        style: { bgcolor: COLORS.beat, color: COLORS.black },
      },
    ],
  };
  presets['connection'] = {
    type: 'simple',
    name: 'Connection status',
    keywords: ['status', 'connection', 'show'],
    style: base(`${v('show_name')}\n${v('server_status')}`, COLORS.red),
    steps: [{ down: [], up: [] }],
    feedbacks: [
      {
        feedbackId: 'connected',
        options: {},
        style: { bgcolor: COLORS.green, color: COLORS.white },
      },
    ],
  };
  masterGroups.push('blackout', 'grand_master', 'release_all', 'house_look');

  const structure: PresetSet['structure'] = [
    {
      id: 'cuelists',
      name: 'Cuelists',
      description: 'GO, Back, Release and master for cuelists 1 to 8',
      definitions: cuelistGroups,
    },
    {
      id: 'masters',
      name: 'Masters and house',
      definitions: [{ id: 'masters', type: 'simple', name: 'Masters', presets: masterGroups }],
    },
    {
      id: 'tempo',
      name: 'Tempo and status',
      definitions: [
        {
          id: 'tempo',
          type: 'simple',
          name: 'Tempo and status',
          presets: ['tap_tempo', 'connection'],
        },
      ],
    },
  ];
  return { structure, presets };
}
