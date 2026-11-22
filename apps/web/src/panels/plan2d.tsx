import { BeaconError, fixtureMove, venuePlanSchema, venueSetPlan } from '@beacon/core';
import type { Fixture } from '@beacon/core';
import type { PlanChanges } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  planImageUrl,
  profileMap,
  uploadPlanBackground,
  useFixtures,
  usePlan,
  useProfiles,
} from '../api/rig-queries.js';
import { usePlanLooks, usePreviewLabel } from '../api/plan-looks.js';
import { useEditTarget } from '../api/edit-target.js';
import { useCan, useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { arrangeGrid, calibrateBackground } from '../lib/plan/edit.js';
import type { PlanPoint } from '../lib/plan/edit.js';
import type { PlanTool } from '../lib/plan/controller.js';
import type { Vec2 } from '../lib/plan/geometry.js';
import { isUnplaced } from '../lib/plan/glyph.js';
import type { MoveEntry } from '../lib/plan/move-sender.js';
import { applyMovesToFixtures, rigKeys } from '../lib/rig-cache.js';
import { usePlanPreviewRequest } from '../state/plan-preview-request.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { PromptDialog } from '../ui/dialog.js';
import { useToast } from '../ui/toast.js';
import controls from '../ui/controls.module.css';
import panel from '../ui/panel.module.css';
import {
  BoxSelectIcon,
  FitIcon,
  GearIcon,
  HandIcon,
  PlanIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './plan/icons.js';
import { PlanLookReadout } from './plan/look-readout.js';
import { PlanQuickControls } from './plan/quick-controls.js';
import { PlanCanvas } from './plan/plan-canvas.js';
import type { PlanCanvasHandle } from './plan/plan-canvas.js';
import { PlanSettingsDialog } from './plan/plan-settings.js';
import { SceneSettingsDialog } from './scene/scene-settings-dialog.js';
import { PlanToolbar } from './plan/plan-toolbar.js';
import { UnplacedDrawer } from './plan/unplaced-drawer.js';
import { EditTargetBanner } from './edit-target-banner.js';
import { definePanel } from './panel-definition.js';
import styles from './plan2d.module.css';

/** The 2D Plan: top-down positions of every fixture (SPEC §10.2). */
function Plan2dPanel() {
  const { t } = useTranslation();
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const can = useCan();
  const canEdit = can('patch.edit');
  const canProgram = can('program.edit');
  const plan = usePlan();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const selection = useFixtureSelection();
  const canvas = useRef<PlanCanvasHandle>(null);
  const [tool, setTool] = useState<PlanTool>('box');
  const [drawerOpen, setDrawerOpen] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sceneOpen, setSceneOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [calibration, setCalibration] = useState<Vec2[] | null>(null);
  const [calibrationAsk, setCalibrationAsk] = useState<Vec2[] | null>(null);
  /** Fixtures dropped from the drawer this session count as placed even at exactly (0, 0, 0). */
  const [placedHere, setPlacedHere] = useState<ReadonlySet<string>>(new Set());

  // Live shows what the output is doing (`state:fixtures`); Preview shows a cue or the blind
  // programmer without touching the output (SPEC §5.4).
  const [mode, setMode] = useState<'live' | 'preview'>('live');
  const [mergeLive, setMergeLive] = useState(false);
  const [showProgrammer, setShowProgrammer] = useState(false);
  const previewing = mode === 'preview';
  // "Preview this change" from the AI Review panel and the cue panels switches the plan here.
  const showPreview = useCallback(() => {
    setShowProgrammer(false);
    setMode('preview');
  }, []);
  usePlanPreviewRequest(showPreview);

  // The plan shows what you are editing (SPEC §5.4): a selected cue puts it in Preview so the
  // changes are visible without touching the output, and going back to Live (the programmer)
  // returns to Live unless the user had chosen Preview themselves.
  const target = useEditTarget();
  const targetKey = target.kind === 'cue' ? (target.cueId ?? '') : target.kind;
  const autoPreview = useRef(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    if (targetKey === 'live') {
      if (autoPreview.current) {
        autoPreview.current = false;
        setMode('live');
      }
      return;
    }
    setShowProgrammer(false);
    if (modeRef.current === 'live') autoPreview.current = true;
    setMode('preview');
  }, [targetKey]);
  const chooseMode = (next: 'live' | 'preview') => {
    autoPreview.current = false;
    setMode(next);
  };
  const lookState = usePlanLooks({ previewing, mergeLive, showProgrammer });
  const { looks } = lookState;

  const profilesById = useMemo(() => profileMap(profiles.data), [profiles.data]);
  const all = fixtures.data;
  const { placed, unplaced } = useMemo(() => {
    const list = all ?? [];
    return {
      placed: list.filter((f) => placedHere.has(f.id) || !isUnplaced(f)),
      unplaced: list.filter((f) => !placedHere.has(f.id) && isUnplaced(f)),
    };
  }, [all, placedHere]);

  // Selected fixtures that no longer exist drop out of the shared selection.
  useEffect(() => {
    if (all) fixtureSelection.retain(new Set(all.map((f) => f.id)));
  }, [all]);

  const send = useCallback(
    async (moves: MoveEntry[]) => {
      await client.command(fixtureMove, { moves });
      // Do not wait for the show.changes echo: the cache already shows what the server saved.
      queryClient.setQueryData(rigKeys.fixtures, (current: typeof all) =>
        current ? applyMovesToFixtures(current, moves) : current,
      );
    },
    [client, queryClient],
  );
  const onSendError = useCallback(
    (error: unknown) => {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
      void queryClient.invalidateQueries({ queryKey: rigKeys.fixtures });
    },
    [queryClient, t, toast],
  );

  const applyPlan = useCallback(
    async (changes: PlanChanges) => {
      setBusy(true);
      try {
        const next = await client.command(venueSetPlan, changes);
        queryClient.setQueryData(rigKeys.plan, next);
        return true;
      } catch (error) {
        toast.push({ kind: 'error', message: errorMessage(t, error) });
        return false;
      } finally {
        setBusy(false);
      }
    },
    [client, queryClient, t, toast],
  );

  const onUpload = async (file: File) => {
    setBusy(true);
    try {
      queryClient.setQueryData(rigKeys.plan, await uploadPlanBackground(client, file));
      toast.push({ kind: 'success', message: t('plan.settings.uploaded') });
    } catch (error) {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  const onRemoveBackground = async () => {
    setBusy(true);
    try {
      const next = await client.request('DELETE', '/plan/background', { schema: venuePlanSchema });
      queryClient.setQueryData(rigKeys.plan, next);
    } catch (error) {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  const planData = plan.data;
  const background = planData?.background;

  const finishCalibration = async (points: Vec2[], meters: number) => {
    const [a, b] = points;
    if (!background || !a || !b) return;
    const next = calibrateBackground(background, a, b, meters);
    if (!next) {
      toast.push({ kind: 'error', message: t('plan.calibrate.invalid') });
      return;
    }
    if (await applyPlan({ background: next })) {
      toast.push({ kind: 'success', message: t('plan.calibrate.done') });
    }
  };

  // Escape leaves calibration mode.
  useEffect(() => {
    if (!calibration) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCalibration(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [calibration]);

  const selectedPoints = useMemo<PlanPoint[]>(() => {
    const byId = new Map<string, Fixture>(placed.map((f) => [f.id, f]));
    return selection.flatMap((id) => {
      const f = byId.get(id);
      return f ? [{ id, x: f.position.x, y: f.position.y }] : [];
    });
  }, [placed, selection]);

  const markPlaced = (ids: readonly string[]) =>
    setPlacedHere((current) => new Set([...current, ...ids]));

  const dropFromDrawer = (id: string, clientX: number, clientY: number, bypassSnap: boolean) => {
    const handle = canvas.current;
    const world = handle?.clientToWorld(clientX, clientY);
    if (!handle || !world) return;
    const point = handle.snapped(world, bypassSnap);
    markPlaced([id]);
    void handle.commitPositions([{ id, x: point.x, y: point.y }]);
  };

  const placeAll = () => {
    if (!planData || unplaced.length === 0) return;
    const spacing = Math.max(planData.gridM * 2, 1);
    const columns = Math.max(1, Math.floor((planData.widthM - 2) / spacing) + 1);
    const corner = { x: -planData.widthM / 2 + 1, y: planData.depthM - 1 };
    const points = arrangeGrid(
      unplaced.map((f) => ({ id: f.id, ...corner })),
      { columns, spacingX: spacing, spacingY: spacing },
    );
    markPlaced(points.map((p) => p.id));
    void canvas.current?.commitPositions(points);
  };

  const previewLabel = usePreviewLabel(lookState, previewing, showProgrammer);

  if (plan.isError || fixtures.isError) {
    const error = plan.error ?? fixtures.error;
    const noShow = BeaconError.is(error) && error.code === 'CONFLICT';
    return (
      <div className={panel.root}>
        <p className={panel.empty} role="alert">
          {noShow ? t('plan.noShow') : errorMessage(t, error)}
        </p>
      </div>
    );
  }
  if (!planData || !all) {
    return (
      <div className={panel.root}>
        <p className={panel.muted}>{t('common.loading')}</p>
      </div>
    );
  }

  return (
    <div className={styles.root} data-mode={mode}>
      <div className={styles.header}>
        <div className={styles.segmented} role="group" aria-label={t('plan.mode.label')}>
          <button
            type="button"
            className={styles.segment}
            aria-pressed={!previewing}
            onClick={() => chooseMode('live')}
          >
            {t('plan.mode.live')}
          </button>
          <button
            type="button"
            className={`${styles.segment} ${styles.segmentPreview}`}
            aria-pressed={previewing}
            title={t('plan.mode.previewHint')}
            onClick={() => chooseMode('preview')}
          >
            {t('plan.mode.preview')}
          </button>
        </div>
        {previewing ? (
          <>
            <span className={styles.badge} data-testid="plan-preview-badge">
              {t('plan.preview.badge')}
            </span>
            <span className={styles.previewLabel} role="status" data-testid="plan-preview-label">
              {previewLabel}
            </span>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={mergeLive}
                onChange={(event) => setMergeLive(event.target.checked)}
              />
              {t('plan.preview.mergeLive')}
            </label>
            <label className={controls.checkbox}>
              <input
                type="checkbox"
                checked={showProgrammer}
                onChange={(event) => setShowProgrammer(event.target.checked)}
              />
              {t('plan.preview.showProgrammer')}
            </label>
          </>
        ) : null}
        <span className={styles.spacer} />
        <div className={styles.segmented} role="group" aria-label={t('plan.tool.label')}>
          <button
            type="button"
            className={styles.segment}
            aria-pressed={tool === 'box'}
            title={t('plan.tool.box')}
            aria-label={t('plan.tool.box')}
            onClick={() => setTool('box')}
          >
            <BoxSelectIcon />
          </button>
          <button
            type="button"
            className={styles.segment}
            aria-pressed={tool === 'pan'}
            title={t('plan.tool.pan')}
            aria-label={t('plan.tool.pan')}
            onClick={() => setTool('pan')}
          >
            <HandIcon />
          </button>
        </div>
        <Button
          variant="ghost"
          aria-label={t('plan.zoomOut')}
          title={t('plan.zoomOut')}
          onClick={() => canvas.current?.zoomBy(1 / 1.4)}
        >
          <ZoomOutIcon />
        </Button>
        <Button
          variant="ghost"
          aria-label={t('plan.zoomIn')}
          title={t('plan.zoomIn')}
          onClick={() => canvas.current?.zoomBy(1.4)}
        >
          <ZoomInIcon />
        </Button>
        <Button
          variant="ghost"
          aria-label={t('plan.fit')}
          title={t('plan.fit')}
          onClick={() => canvas.current?.fit()}
        >
          <FitIcon />
        </Button>
        <Button
          variant="ghost"
          aria-pressed={drawerOpen}
          onClick={() => setDrawerOpen((open) => !open)}
        >
          {t('plan.unplaced.toggle', { count: unplaced.length })}
        </Button>
        {canEdit ? (
          <Button
            variant="ghost"
            aria-label={t('plan.settings.open')}
            title={t('plan.settings.open')}
            onClick={() => setSettingsOpen(true)}
          >
            <GearIcon />
          </Button>
        ) : null}
      </div>

      <EditTargetBanner compact>
        {target.kind === 'cue' && !previewing ? (
          <Button onClick={() => chooseMode('preview')} data-testid="edit-target-show-preview">
            {t('editTarget.showPreview')}
          </Button>
        ) : null}
      </EditTargetBanner>
      {canProgram ? <PlanQuickControls selection={selection} /> : null}

      <PlanToolbar
        points={selectedPoints}
        canEdit={canEdit}
        onApply={(points) => void canvas.current?.commitPositions(points)}
      />

      {calibration ? (
        <div className={styles.banner} role="status">
          <span>
            {calibration.length === 0 ? t('plan.calibrate.first') : t('plan.calibrate.second')}
          </span>
          <Button onClick={() => setCalibration(null)}>{t('common.cancel')}</Button>
        </div>
      ) : null}

      <div className={`${styles.body} ${previewing ? styles.bodyPreview : ''}`}>
        <PlanCanvas
          ref={canvas}
          looks={looks}
          mode={mode}
          label={t('plan.canvasLabel')}
          plan={planData}
          fixtures={placed}
          profiles={profilesById}
          selection={selection}
          onSelect={(ids) => fixtureSelection.set(ids)}
          canEdit={canEdit}
          tool={tool}
          send={send}
          onSendError={onSendError}
          backgroundUrl={background ? planImageUrl(client, background.imageId) : null}
          calibration={
            calibration
              ? {
                  points: calibration,
                  onPick: (point) => {
                    const next = [...calibration, point];
                    if (next.length >= 2) {
                      setCalibration(null);
                      setCalibrationAsk(next);
                    } else setCalibration(next);
                  },
                }
              : null
          }
        />
        {drawerOpen ? (
          <UnplacedDrawer
            fixtures={unplaced}
            selection={selection}
            canEdit={canEdit}
            onToggleSelect={(id) => fixtureSelection.toggle(id)}
            onDrop={dropFromDrawer}
            onPlaceAll={placeAll}
          />
        ) : null}
      </div>

      <PlanLookReadout fixtures={placed} store={looks} />

      {all.length === 0 ? <p className={styles.empty}>{t('plan.noFixtures')}</p> : null}

      <PlanSettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        plan={planData}
        busy={busy}
        onSave={(changes) => {
          if (Object.keys(changes).length === 0) {
            setSettingsOpen(false);
            return;
          }
          void applyPlan(changes).then((ok) => {
            if (ok) setSettingsOpen(false);
          });
        }}
        onUpload={(file) => void onUpload(file)}
        onRemoveBackground={() => void onRemoveBackground()}
        onCalibrate={() => {
          setSettingsOpen(false);
          setCalibration([]);
        }}
        onOpenScene={() => {
          setSettingsOpen(false);
          setSceneOpen(true);
        }}
      />
      <SceneSettingsDialog
        open={sceneOpen}
        onOpenChange={setSceneOpen}
        stage={{ widthM: planData.widthM, depthM: planData.depthM }}
      />

      <PromptDialog
        open={calibrationAsk !== null}
        onOpenChange={(open) => {
          if (!open) setCalibrationAsk(null);
        }}
        title={t('plan.calibrate.title')}
        label={t('plan.calibrate.distance')}
        confirmLabel={t('plan.calibrate.apply')}
        onSubmit={(value) => {
          const points = calibrationAsk;
          setCalibrationAsk(null);
          const meters = Number(value.replace(',', '.'));
          if (points && meters > 0) void finishCalibration(points, meters);
          else toast.push({ kind: 'error', message: t('plan.calibrate.invalid') });
        }}
      />
    </div>
  );
}

export const plan2dPanel = definePanel({
  id: 'plan2d',
  titleKey: 'panels.plan2d.title',
  descriptionKey: 'panels.plan2d.description',
  icon: PlanIcon,
  component: Plan2dPanel,
  permission: 'show.view',
  singleton: true,
});
