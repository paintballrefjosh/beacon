import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { browserFrameClock } from '../lib/frame-clock.js';
import { animatedEffects, FxPreviewAnimator } from '../lib/plan/fx-preview.js';
import { FixtureLookStore } from '../lib/plan/look-store.js';
import { isBlind } from '../lib/programmer-model.js';
import { useCueFocus } from '../state/cue-focus.js';
import { planPreviewRequest, usePlanPreviewOverride } from '../state/plan-preview-request.js';
import { useEditTarget } from './edit-target.js';
import { useFixtureStateStream } from './fixture-state.js';
import { usePlaybackLive } from './playback.js';
import { usePlanPreview } from './plan-preview.js';
import type { PreviewSource } from './plan-preview.js';
import { useCuelist } from './program.js';
import { useProgrammer } from './programmer.js';
import { useTempoClock } from './tempo.js';

/**
 * What the visualizers show (SPEC §5.4). There is no Live/Preview switch: the view follows
 * what the user is editing.
 *
 * - `stage`: the Live tab is the edit target: the real output (`state:fixtures`).
 * - `cue`: a cue is the edit target: that cue's look as it would play, tracking included,
 *   not merged with what is live.
 * - `blind`: Live is the edit target and the programmer is blind: the output with the blind
 *   staged values on top.
 * - `requested`: "Preview this change" (AI Review, Cue Editor) shows a cue until the edit
 *   target changes or the user asks for the stage.
 *
 * While the cue shown is the one fading in on stage (after GO or Back), the view draws the real
 * output instead of the cue's finished look, so the fade is seen as it happens; at the end of the
 * fade it goes back to the cue's own look.
 */
export type PlanViewKind = 'stage' | 'cue' | 'blind' | 'requested';

export interface PlanView {
  kind: PlanViewKind;
  /** The tone of the label pill: green for the output, blue for a cue, amber for blind edits. */
  tone: 'ok' | 'info' | 'warn';
  /** "On stage", "Cue 3 · Worship Set — not on stage", "Blind edits — not on stage". */
  label: string;
  /** What is drawn is not (only) the output. */
  previewing: boolean;
  /** The preview could not be loaded. */
  error: boolean;
  /** A cue was asked for explicitly: the label offers "Show stage". */
  canShowStage: boolean;
  showStage: () => void;
}

/**
 * The one data path behind every visualizer (2D Plan, 3D Visualizer; SPEC §5.4, §10.2).
 * A preview is a plain read of resolved state, written into the {@link FixtureLookStore} and
 * animated on the tempo clock; it never sends a command. The store is outside React, so a
 * 30 Hz stream re-renders nothing; the visualizer subscribes to it directly.
 */
export function usePlanLooks() {
  const { t } = useTranslation();
  const target = useEditTarget();
  const programmer = useProgrammer();
  const focus = useCueFocus();
  const override = usePlanPreviewOverride();
  const playback = usePlaybackLive();

  // Which cue (if any) the view shows, and how.
  let kind: PlanViewKind = 'stage';
  let cue: { cuelistId: string; cueId: string } | null = null;
  if (override) {
    kind = 'requested';
    cue = override;
  } else if (target.kind === 'cue' && target.cuelistId && target.cueId) {
    kind = 'cue';
    cue = { cuelistId: target.cuelistId, cueId: target.cueId };
  } else if (target.kind === 'many') {
    // Several cues selected: show the one in focus, when there is one.
    if (focus.cuelistId && focus.cueId) {
      kind = 'cue';
      cue = { cuelistId: focus.cuelistId, cueId: focus.cueId };
    }
  } else if (isBlind(programmer?.mode)) {
    kind = 'blind';
  }
  const previewing = kind !== 'stage';
  const cuelistId = cue?.cuelistId ?? null;
  const cueId = cue?.cueId ?? null;
  const live = cuelistId ? playback.cuelists.get(cuelistId) : undefined;
  const onStage = cueId !== null && live?.activeCueId === cueId && !live.releasing;
  /** The cue shown is fading in on stage: draw the output so the fade is seen. */
  const fadingOnStage = kind === 'cue' && onStage && (live?.progress ?? 1) < 1;
  const showPreview = previewing && !fadingOnStage;
  const source = useMemo<PreviewSource | null>(() => {
    if (kind === 'blind') return { kind: 'programmer' };
    return cuelistId && cueId ? { kind: 'cue', cuelistId, cueId } : null;
  }, [kind, cuelistId, cueId]);
  const mergeLive = kind === 'blind';

  const looks = useMemo(() => new FixtureLookStore(), []);
  const preview = usePlanPreview({ enabled: previewing, source, mergeLive });
  const previewData = preview.data;
  // At the end of a fade the cue's look replaces every look at once: no need to clear first.
  useFixtureStateStream(looks, !showPreview, { clearOnStop: !previewData });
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
    if (!showPreview) {
      animator.stop();
      return;
    }
    if (!source) {
      animator.stop();
      looks.clear();
    } else if (previewData) {
      const visuals = previewData.fixtures;
      looks.replaceAll(visuals, previewData.programVersion);
      animator.load(
        visuals,
        previewData.slotValues,
        animatedEffects(previewData.programEffects ?? []),
      );
    }
  }, [looks, animator, showPreview, source, previewData]);

  // The label.
  const cuelist = useCuelist(cuelistId);
  const shownCue = cuelist.data?.cues.find((c) => c.id === cue?.cueId);
  const error = previewing && preview.isError;
  let label: string;
  let tone: PlanView['tone'] = 'info';
  if (kind === 'stage') {
    label = t('plan.view.stage');
    tone = 'ok';
  } else if (error) {
    label = t('plan.view.error');
    tone = 'warn';
  } else if (kind === 'blind') {
    label = t('plan.view.blind');
    tone = 'warn';
  } else if (!cue || !shownCue) {
    label = t('plan.view.loading');
  } else {
    const args = {
      cuelist: cuelist.data?.name ?? '…',
      number: shownCue.number,
      name: shownCue.name,
    };
    label = onStage
      ? t(shownCue.name ? 'plan.view.cueNamedOn' : 'plan.view.cueOn', args)
      : t(shownCue.name ? 'plan.view.cueNamed' : 'plan.view.cue', args);
    if (onStage) tone = 'ok';
  }

  const view: PlanView = {
    kind,
    tone,
    label,
    previewing,
    error,
    canShowStage: kind === 'requested',
    showStage: () => planPreviewRequest.clear(),
  };
  return { looks, view };
}
