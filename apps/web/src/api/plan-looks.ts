import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { browserFrameClock } from '../lib/frame-clock.js';
import { animatedEffects, FxPreviewAnimator } from '../lib/plan/fx-preview.js';
import { FixtureLookStore } from '../lib/plan/look-store.js';
import type { VisualInput } from '../lib/plan/visual.js';
import { useCueFocus } from '../state/cue-focus.js';
import { useFixtureStateStream } from './fixture-state.js';
import { usePlanPreview } from './plan-preview.js';
import type { PreviewSource } from './plan-preview.js';
import { useCuelist } from './program.js';
import { useTempoClock } from './tempo.js';

export interface PlanLooksOptions {
  /** Preview (a cue or the blind programmer) instead of Live (`state:fixtures`). */
  previewing: boolean;
  /** Preview only: lay the look over what is live now. */
  mergeLive: boolean;
  /** Preview only: show the caller's blind programmer instead of the focused cue. */
  showProgrammer: boolean;
  /**
   * Preview only: add what the visual summary does not carry (zoom, shutter) from the slot
   * values before the look is stored. Must be a stable function (memoised).
   */
  enrich?: (
    visuals: readonly VisualInput[],
    slotValues: Readonly<Record<string, number>>,
  ) => readonly VisualInput[];
}

/**
 * The one data path behind every visualizer (2D Plan, 3D Visualizer; SPEC §5.4, §10.2).
 *
 * - **Live**: the `state:fixtures` topic feeds the returned {@link FixtureLookStore}.
 * - **Preview**: the cue focused in any Cuelists / Cue Sheet panel (or the blind programmer)
 *   is fetched as resolved state, written into the store, and its effects are animated on
 *   the tempo clock by a {@link FxPreviewAnimator}. A preview never sends a command.
 *
 * The store is outside React, so a 30 Hz stream re-renders nothing; the visualizer
 * subscribes to it directly.
 */
export function usePlanLooks(options: PlanLooksOptions) {
  const { previewing, mergeLive, showProgrammer, enrich } = options;
  const looks = useMemo(() => new FixtureLookStore(), []);
  const focus = useCueFocus();
  const focusedList = useCuelist(previewing ? focus.cuelistId : null);
  const source = useMemo<PreviewSource | null>(() => {
    if (!previewing) return null;
    if (showProgrammer) return { kind: 'programmer' };
    return focus.cuelistId && focus.cueId
      ? { kind: 'cue', cuelistId: focus.cuelistId, cueId: focus.cueId }
      : null;
  }, [previewing, showProgrammer, focus.cuelistId, focus.cueId]);
  useFixtureStateStream(looks, !previewing);
  const preview = usePlanPreview({ enabled: previewing, source, mergeLive });
  const previewData = preview.data;
  useEffect(() => {
    if (!previewing) return;
    return () => looks.clear();
  }, [looks, previewing]);

  // A preview that has effects is animated here, on the tempo of the output (no React state).
  const tempo = useTempoClock();
  const animator = useMemo(
    () => new FxPreviewAnimator(looks, tempo.clock, browserFrameClock),
    [looks, tempo.clock],
  );
  useEffect(() => () => animator.stop(), [animator]);
  useEffect(() => {
    if (!previewing) {
      animator.stop();
      return;
    }
    if (!source) {
      animator.stop();
      looks.clear();
    } else if (previewData) {
      const visuals = enrich
        ? enrich(previewData.fixtures, previewData.slotValues)
        : previewData.fixtures;
      looks.replaceAll(visuals, previewData.programVersion);
      animator.load(
        visuals,
        previewData.slotValues,
        animatedEffects(previewData.programEffects ?? []),
      );
    }
  }, [looks, animator, previewing, source, previewData, enrich]);

  return { looks, source, preview, focus, focusedList };
}

/** The one-line description of what Preview shows ("Worship Set 5 Bridge", errors, hints). */
export function usePreviewLabel(
  state: Pick<ReturnType<typeof usePlanLooks>, 'preview' | 'focus' | 'focusedList'>,
  previewing: boolean,
  showProgrammer: boolean,
): string {
  const { t } = useTranslation();
  const { preview, focus, focusedList } = state;
  if (!previewing) return '';
  if (preview.isError) return t('plan.preview.error');
  if (showProgrammer) return t('plan.preview.programmer');
  if (!focus.cuelistId) return t('plan.preview.none');
  const cuelist = focusedList.data?.name ?? '…';
  const cue = focusedList.data?.cues.find((c) => c.id === focus.cueId);
  if (!focus.cueId || !cue) return t('plan.preview.noCue', { cuelist });
  return cue.name
    ? t('plan.preview.cueNamed', { cuelist, number: cue.number, name: cue.name })
    : t('plan.preview.cue', { cuelist, number: cue.number });
}
