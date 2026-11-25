import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { usePlanLooks, usePreviewLabel } from '../../api/plan-looks.js';
import {
  planImageUrl,
  profileMap,
  useFixtures,
  usePlan,
  useProfiles,
  useRoomObjects,
  useVenueScene,
} from '../../api/rig-queries.js';
import { useLiveHeldIds } from '../../api/live-holds.js';
import { useCan, useClient } from '../../api/session.js';
import { errorMessage } from '../../lib/errors.js';
import { browserFrameClock } from '../../lib/frame-clock.js';
import { isUnplaced } from '../../lib/plan/glyph.js';
import { installVizDebug } from '../../lib/viz/debug.js';
import { toVizFixture } from '../../lib/viz/fixture-model.js';
import { emits, hazeLevel } from '../../lib/viz/beam.js';
import { loadPrefs, savePrefs } from '../../lib/viz/prefs.js';
import type { VizPrefs, VizQuality } from '../../lib/viz/prefs.js';
import type { CameraPreset } from '../../lib/viz/camera.js';
import { VisualizerScene, createWebGlRenderer } from '../../lib/viz/three/visualizer-scene.js';
import type { RendererLike } from '../../lib/viz/three/visualizer-scene.js';
import type { ModelBounds } from '../../lib/scene.js';
import { fixtureSelection, useFixtureSelection } from '../../state/selection.js';
import { Button } from '../../ui/button.js';
import { LiveHeldChip } from '../../ui/live-held-chip.js';
import panel from '../../ui/panel.module.css';
import { MvrImportDialog } from '../mvr/mvr-import-dialog.js';
import { SceneSettingsDialog } from '../scene/scene-settings-dialog.js';
import styles from '../visualizer3d.module.css';
import { VizToolbar } from './viz-toolbar.js';

export interface VisualizerViewProps {
  /** Identifies the panel instance for remembering the camera and display options. */
  panelId?: string;
  /** Test seam: the renderer to draw with (default: WebGL). May throw. */
  rendererFactory?: (canvas: HTMLCanvasElement) => RendererLike;
}

const CLICK_SLOP_PX = 6;
const CLICK_MAX_MS = 600;

/**
 * The 3D Visualizer panel (SPEC §10.2): the rig in a three.js scene, fed by the same data path
 * as the 2D plan (Live from `state:fixtures`; Preview of the focused cue or the blind
 * programmer, with effects animated). This module is loaded lazily, so three.js stays out of
 * the main chunk.
 */
export function VisualizerView({ panelId = 'default', rendererFactory }: VisualizerViewProps) {
  const { t } = useTranslation();
  const client = useClient();
  const plan = usePlan();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const selection = useFixtureSelection();
  const profilesById = useMemo(() => profileMap(profiles.data), [profiles.data]);
  const canEdit = useCan()('patch.edit');
  const [sceneOpen, setSceneOpen] = useState(false);
  const [mvrOpen, setMvrOpen] = useState(false);
  const [roomBounds, setRoomBounds] = useState<ModelBounds | null>(null);

  const [prefs, setPrefs] = useState<VizPrefs>(() => loadPrefs(panelId));
  const prefsRef = useRef(prefs);
  const updatePrefs = useCallback(
    (change: Partial<VizPrefs>) => {
      const next = { ...prefsRef.current, ...change };
      prefsRef.current = next;
      setPrefs(next);
      savePrefs(panelId, next);
    },
    [panelId],
  );

  // Live / Preview, as in the 2D plan.
  const [mode, setMode] = useState<'live' | 'preview'>('live');
  const [mergeLive, setMergeLive] = useState(false);
  const [showProgrammer, setShowProgrammer] = useState(false);
  const previewing = mode === 'preview';
  const lookState = usePlanLooks({ previewing, mergeLive, showProgrammer });
  const { looks } = lookState;
  const previewLabel = usePreviewLabel(lookState, previewing, showProgrammer);

  const vizFixtures = useMemo(
    () =>
      (fixtures.data ?? [])
        .filter((f) => !isUnplaced(f))
        .map((f) => toVizFixture(f, profilesById.get(f.profileId))),
    [fixtures.data, profilesById],
  );

  // ---- the scene ------------------------------------------------------------------------
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [scene, setScene] = useState<VisualizerScene | null>(null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    let created: VisualizerScene;
    try {
      const renderer = (rendererFactory ?? createWebGlRenderer)(element);
      created = new VisualizerScene({ renderer, clock: browserFrameClock });
    } catch {
      setUnavailable(true);
      return;
    }
    setScene(created);
    return () => {
      created.dispose();
      setScene(null);
    };
  }, [rendererFactory]);

  // Size, and pause while hidden (another dock tab, zero size, a hidden browser tab).
  useEffect(() => {
    const element = host.current;
    if (!scene || !element) return;
    let intersecting = true;
    let sized = false;
    const apply = () => {
      scene.setVisible(intersecting && sized && document.visibilityState !== 'hidden');
    };
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      sized = width > 0 && height > 0;
      scene.setSize(width, height, window.devicePixelRatio || 1);
      apply();
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    let intersect: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== 'undefined') {
      intersect = new IntersectionObserver((entries) => {
        const last = entries[entries.length - 1];
        if (last) intersecting = last.isIntersecting;
        apply();
      });
      intersect.observe(element);
    }
    document.addEventListener('visibilitychange', apply);
    return () => {
      resize.disconnect();
      intersect?.disconnect();
      document.removeEventListener('visibilitychange', apply);
    };
  }, [scene]);

  // Saved camera (before the plan frames the default one) and its persistence.
  useEffect(() => {
    if (!scene) return;
    const saved = prefsRef.current.camera;
    if (saved) scene.setCamera(saved);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = scene.onCameraChange((camera) => {
      clearTimeout(timer);
      timer = setTimeout(() => updatePrefs({ camera }), 300);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [scene, updatePrefs]);

  const planData = plan.data;
  const background = planData?.background;
  const backgroundUrl = background ? planImageUrl(client, background.imageId) : null;
  useEffect(() => {
    scene?.setStageLabels({ upstage: t('plan.upstage'), audience: t('plan.audience') });
  }, [scene, t]);
  useEffect(() => {
    if (!scene || !planData) return;
    scene.setPlan(
      {
        widthM: planData.widthM,
        depthM: planData.depthM,
        gridM: planData.gridM,
        background,
      },
      backgroundUrl,
    );
  }, [scene, planData, background, backgroundUrl]);
  // The room model and floor of the venue (a missing or failing scene keeps the plain stage).
  const venueScene = useVenueScene();
  const sceneData = venueScene.data;
  useEffect(() => {
    if (!scene) return;
    scene.setVenueScene(sceneData ?? { floor: { visible: true } }, (modelId) =>
      client.roomModelUrl(modelId),
    );
  }, [scene, sceneData, client]);
  // Set pieces (risers, trusses, people, furniture); names follow the labels toggle.
  const roomObjects = useRoomObjects().data;
  useEffect(() => scene?.setRoomObjects(roomObjects ?? []), [scene, roomObjects]);
  useEffect(() => scene?.roomObjects.setLabels(prefs.labels), [scene, prefs.labels]);
  // The loaded model's box, for "Fit model to stage" in the scene dialog.
  useEffect(() => {
    if (!scene) return;
    setRoomBounds(scene.room.bounds);
    scene.room.onBounds(setRoomBounds);
    return () => scene.room.onBounds(null);
  }, [scene]);
  useEffect(() => scene?.setFixtures(vizFixtures), [scene, vizFixtures]);
  useEffect(() => scene?.bindStore(looks), [scene, looks]);
  useEffect(() => scene?.fixtures.setSelection(selection), [scene, selection]);
  // Live has priority over cues: fixtures it holds get a small "L", in Live and in Preview.
  const liveHeld = useLiveHeldIds();
  useEffect(() => scene?.fixtures.setLiveHeld(liveHeld), [scene, liveHeld]);
  const liveHeldHere = vizFixtures.filter((f) => liveHeld.has(f.id)).length;
  useEffect(() => scene?.fixtures.setLabels(prefs.labels), [scene, prefs.labels]);
  useEffect(() => scene?.fixtures.setBeams(prefs.beams), [scene, prefs.beams]);
  // Haze: the venue's setting unless this viewer chose otherwise; the venue's density either way.
  const venueHaze = sceneData?.haze;
  const hazeOn = prefs.haze ?? venueHaze?.enabled ?? false;
  const haze = hazeLevel(hazeOn, venueHaze?.density ?? 0.3);
  useEffect(() => scene?.setHaze(haze), [scene, haze]);
  useEffect(
    () =>
      scene?.fixtures.setGoboUrl((profileId, name) => client.profileResourceUrl(profileId, name)),
    [scene, client],
  );
  useEffect(() => scene?.setQuality(prefs.quality), [scene, prefs.quality]);

  // Selected fixtures that no longer exist drop out of the shared selection.
  useEffect(() => {
    if (fixtures.data) fixtureSelection.retain(new Set(fixtures.data.map((f) => f.id)));
  }, [fixtures.data]);

  // ---- summary for screen readers (and a glance) -----------------------------------------
  const [lit, setLit] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const count = () => {
      timer = undefined;
      let n = 0;
      for (const f of vizFixtures) {
        const look = looks.get(f.id);
        if (look && emits(look)) n++;
      }
      setLit(n);
    };
    count();
    const off = looks.subscribe(() => {
      timer ??= setTimeout(count, 250);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [looks, vizFixtures]);
  const summary = t('visualizer3d.summary', { count: vizFixtures.length, lit });

  // ---- debug / e2e view -----------------------------------------------------------------
  const stateRef = useRef({ mode, prefs, count: vizFixtures.length, lit });
  stateRef.current = { mode, prefs, count: vizFixtures.length, lit };
  const roomNameRef = useRef<string | null>(null);
  roomNameRef.current = sceneData?.model?.name ?? null;
  useEffect(() => {
    if (!scene) return;
    return installVizDebug({
      fixtures: () => scene.applied(),
      state: () => ({
        mode: stateRef.current.mode,
        fixtures: stateRef.current.count,
        lit: stateRef.current.lit,
        quality: stateRef.current.prefs.quality,
        beams: stateRef.current.prefs.beams,
        labels: stateRef.current.prefs.labels,
        haze: scene.fixtures.haze,
        gobos: {
          held: scene.fixtures.goboTextures.keys(),
          loaded: scene.fixtures.goboTextures.loadedKeys(),
        },
        frames: scene.frames,
      }),
      room: () => ({
        loaded: scene.room.bounds !== null,
        name: roomNameRef.current,
        bbox: scene.room.bounds,
      }),
      roomObjects: () => scene.roomObjects.stats(),
      renderNow: () => scene.renderNow(),
      sampleFloorSpot: (number) => scene.sampleFloorSpot(number),
      screenPosition: (number) => scene.screenPosition(number),
      stats: () => scene.stats(),
    });
  }, [scene]);

  // ---- picking --------------------------------------------------------------------------
  useEffect(() => {
    const element = canvas.current;
    if (!scene || !element) return;
    let down: { x: number; y: number; at: number; button: number } | null = null;
    const onDown = (event: PointerEvent) => {
      down = { x: event.clientX, y: event.clientY, at: Date.now(), button: event.button };
    };
    const onUp = (event: PointerEvent) => {
      const start = down;
      down = null;
      if (!start || start.button !== 0 || event.button !== 0) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > CLICK_SLOP_PX) return;
      if (Date.now() - start.at > CLICK_MAX_MS) return;
      const id = scene.pick(event.clientX, event.clientY);
      if (id === null) {
        if (!(event.shiftKey || event.ctrlKey || event.metaKey)) fixtureSelection.clear();
      } else if (event.shiftKey || event.ctrlKey || event.metaKey) fixtureSelection.toggle(id);
      else fixtureSelection.set([id]);
    };
    element.addEventListener('pointerdown', onDown);
    element.addEventListener('pointerup', onUp);
    return () => {
      element.removeEventListener('pointerdown', onDown);
      element.removeEventListener('pointerup', onUp);
    };
  }, [scene]);

  // ---- render ---------------------------------------------------------------------------
  if (plan.isError || fixtures.isError) {
    return (
      <div className={panel.root}>
        <p className={panel.empty} role="alert">
          {errorMessage(t, plan.error ?? fixtures.error)}
        </p>
      </div>
    );
  }
  if (unavailable) {
    return (
      <div className={styles.message} role="alert" data-testid="visualizer3d-unavailable">
        <h2>{t('visualizer3d.unavailable.title')}</h2>
        <p>{t('visualizer3d.unavailable.body')}</p>
      </div>
    );
  }

  const quality: VizQuality = prefs.quality;
  return (
    <div
      className={styles.root}
      data-testid="visualizer3d"
      data-mode={mode}
      data-quality={quality}
      data-beams={String(prefs.beams)}
      data-labels={String(prefs.labels)}
      data-haze={String(hazeOn)}
      data-ready={String(scene !== null && planData !== undefined)}
    >
      <VizToolbar
        previewing={previewing}
        onMode={setMode}
        previewLabel={previewLabel}
        mergeLive={mergeLive}
        onMergeLive={setMergeLive}
        showProgrammer={showProgrammer}
        onShowProgrammer={setShowProgrammer}
        labels={prefs.labels}
        onLabels={(labels) => updatePrefs({ labels })}
        beams={prefs.beams}
        onBeams={(beams) => updatePrefs({ beams })}
        haze={hazeOn}
        onHaze={(next) =>
          updatePrefs({ haze: next === (venueHaze?.enabled ?? false) ? null : next })
        }
        quality={quality}
        onQuality={(next) => updatePrefs({ quality: next })}
        onPreset={(preset: CameraPreset) => scene?.setPreset(preset)}
        onReset={() => scene?.setPreset('foh')}
        onFrame={() => scene?.frameRig()}
        summary={summary}
        disabled={scene === null}
        roomName={sceneData?.model?.name ?? null}
        onOpenScene={canEdit ? () => setSceneOpen(true) : undefined}
      />
      <div
        ref={host}
        className={`${styles.body} ${previewing ? styles.bodyPreview : ''}`}
        data-testid="visualizer3d-body"
      >
        <canvas
          ref={canvas}
          className={styles.canvas}
          role="img"
          aria-label={t('visualizer3d.canvasLabel')}
          aria-describedby="visualizer3d-summary"
          data-testid="visualizer3d-canvas"
        />
        <p className={styles.hint}>{t('visualizer3d.hint')}</p>
        {liveHeldHere > 0 ? (
          <div className={styles.liveHeld}>
            <LiveHeldChip count={liveHeldHere} testId="viz-live-held" />
          </div>
        ) : null}
        {fixtures.data && vizFixtures.length === 0 ? (
          <div className={styles.empty} data-testid="visualizer3d-empty">
            <p>{t('visualizer3d.noFixtures')}</p>
            {canEdit ? (
              <Button
                variant="primary"
                data-testid="viz-import-mvr"
                onClick={() => setMvrOpen(true)}
              >
                {t('mvr.open')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {canEdit ? (
        <>
          <SceneSettingsDialog
            open={sceneOpen}
            onOpenChange={setSceneOpen}
            stage={planData ? { widthM: planData.widthM, depthM: planData.depthM } : undefined}
            bounds={roomBounds}
          />
          <MvrImportDialog open={mvrOpen} onOpenChange={setMvrOpen} />
        </>
      ) : null}
    </div>
  );
}
