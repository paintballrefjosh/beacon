import type { Preset, PresetCategory } from '@beacon/core';
import { useTranslation } from 'react-i18next';

/**
 * What the Presets pool can do with the programmer. Applying and recording presets needs the
 * programmer, which arrives in the next wave: until then `apply` and `record` are `null` and the
 * pool renders the buttons disabled with `unavailableReason` as their tooltip.
 *
 * TODO(programmer wave): return real handlers here, e.g.
 *   apply:  (preset) => run(programmerApplyPreset, { presetId: preset.id })
 *   record: (category, over) => run(presetRecord, { category, number: over?.number, ... })
 * Nothing else in the Presets panel has to change.
 */
export interface PresetActions {
  /** Apply a preset to the selected fixtures in the programmer. */
  apply: ((preset: Preset) => void | Promise<void>) | null;
  /** Record the programmer into a new preset of `category`, or overwrite `over`. */
  record: ((category: PresetCategory, over?: Preset) => void | Promise<void>) | null;
  /** Why the actions are unavailable (tooltip text); `null` when they work. */
  unavailableReason: string | null;
}

export function usePresetActions(): PresetActions {
  const { t } = useTranslation();
  return { apply: null, record: null, unavailableReason: t('presets.needsProgrammer') };
}
