import { programmerApplyPreset } from '@beacon/core';
import type { Preset, PresetCategory } from '@beacon/core';
import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditTarget } from '../api/edit-target.js';
import { useCan } from '../api/session.js';
import { fixtureSelection } from '../state/selection.js';
import { flushSelectionSync } from '../state/selection-sync.js';
import { useToast } from '../ui/toast.js';
import { RecordPresetDialog } from './programmer/record.js';

/**
 * What the Presets pool can do with the programmer: apply a preset to the selected fixtures
 * (`programmer.applyPreset`, by reference) and record the programmer into a preset (opens the
 * record dialog, which asks before overwriting). Both need `program.edit`; without it they are
 * `null` and `unavailableReason` says why.
 */
export interface PresetActions {
  /** Apply a preset to the selected fixtures in the programmer. */
  apply: ((preset: Preset) => void | Promise<void>) | null;
  /** Record the programmer into a new preset of `category`, or overwrite `over`. */
  record: ((category: PresetCategory, over?: Preset) => void | Promise<void>) | null;
  /** Why the actions are unavailable (tooltip text); `null` when they work. */
  unavailableReason: string | null;
  /** The record dialog; render it once next to the pool. */
  dialog: ReactNode;
}

interface RecordTarget {
  category: PresetCategory;
  over: Preset | undefined;
}

export function usePresetActions(): PresetActions {
  const { t } = useTranslation();
  const can = useCan();
  const toast = useToast();
  // Applying a preset follows the edit target: into the programmer, or into the selected cue.
  const target = useEditTarget();
  const { run } = target;
  const [recording, setRecording] = useState<RecordTarget | null>(null);
  const allowed = can('program.edit');

  const apply = useCallback(
    async (preset: Preset) => {
      const fixtureIds = [...fixtureSelection.get()];
      if (fixtureIds.length === 0) {
        toast.push({ kind: 'warning', message: t('presets.selectFirst') });
        return;
      }
      if (target.blocked === 'selectOne' || target.blocked === 'locked') {
        toast.push({
          kind: 'warning',
          message: target.blocked === 'locked' ? t('editTarget.locked') : t('editTarget.many'),
        });
        return;
      }
      // The server only reads the ids we send, but keep its own selection in step too.
      await flushSelectionSync();
      await run(programmerApplyPreset, { presetId: preset.id, fixtureIds });
    },
    [run, target.blocked, toast, t],
  );

  const record = useCallback((category: PresetCategory, over?: Preset) => {
    setRecording({ category, over });
  }, []);

  const dialog = (
    <RecordPresetDialog
      open={recording !== null}
      onClose={() => setRecording(null)}
      category={recording?.category}
      over={recording?.over}
    />
  );

  return allowed
    ? { apply, record, unavailableReason: null, dialog }
    : { apply: null, record: null, unavailableReason: t('presets.needsProgrammer'), dialog: null };
}
