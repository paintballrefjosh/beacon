import {
  BeaconError,
  fixtureMove,
  roomCreate,
  roomDelete,
  roomMove,
  redo as redoCommand,
  roomUpdate,
  undo as undoCommand,
  venuePlanSchema,
  venueSetPlan,
} from '@beacon/core';
import type { Fixture, RoomObject } from '@beacon/core';
import type { PlanChanges } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  planImageUrl,
  profileMap,
  uploadPlanBackground,
  useFixtures,
  usePlan,
  useProfiles,
  useRoomObjects,
} from '../api/rig-queries.js';
import { useHistory } from '../api/rig.js';
import { usePlanLooks, usePreviewLabel } from '../api/plan-looks.js';
import { useEditTarget } from '../api/edit-target.js';
import { useLiveHeldIds } from '../api/live-holds.js';
import { useCan, useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { arrangeGrid, calibrateBackground } from '../lib/plan/edit.js';
import type { PlanPoint } from '../lib/plan/edit.js';
import type { PlanTool } from '../lib/plan/controller.js';
import type { RoomCommands, RoomTool } from '../lib/plan/room-editor.js';
import type { Vec2 } from '../lib/plan/geometry.js';
import { isUnplaced } from '../lib/plan/glyph.js';
import type { MoveEntry } from '../lib/plan/move-sender.js';
import { applyMovesToFixtures, rigKeys } from '../lib/rig-cache.js';
import { queryKeys } from '../lib/changes.js';
import { labelWidth } from '../lib/plan/room-geometry.js';
import { usePlanPreviewRequest } from '../state/plan-preview-request.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { PromptDialog } from '../ui/dialog.js';
import { LiveHeldChip } from '../ui/live-held-chip.js';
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
import { PlanCanvas } from './plan/plan-canvas.js';
import type { PlanCanvasHandle } from './plan/plan-canvas.js';
import { PlanSettingsDialog } from './plan/plan-settings.js';
import { SceneSettingsDialog } from './scene/scene-settings-dialog.js';
import { PlanToolbar } from './plan/plan-toolbar.js';
import { RoomIcon } from './plan/room-icons.js';
import { RoomPalette } from './plan/room-palette.js';
import { RoomPanel } from './plan/room-panel.js';
import { UnplacedDrawer } from './plan/unplaced-drawer.js';
import { definePanel } from './panel-definition.js';
import styles from './plan2d.module.css';

const NO_OBJECTS: readonly RoomObject[] = [];

/** The 2D Plan: top-down positions of every fixture (SPEC §10.2). */
function Plan2dPanel() {
  const { t } = useTranslation();
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const can = useCan();
  const canEdit = can('patch.edit');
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

  // Room objects (set pieces): drawn under the fixtures; Room edit mode changes them, so normal
  // use cannot move furniture by accident.
  const roomQuery = useRoomObjects();
  const roomObjects = roomQuery.data ?? NO_OBJECTS;
  const [roomMode, setRoomMode] = useState(false);
  const [roomTool, setRoomTool] = useState<RoomTool>('select');
  const [roomSelection, setRoomSelection] = useState<string[]>([]);
  const [focusName, setFocusName] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [renaming, setRenaming] = useState<RoomObject | null>(null);
  const roomActive = roomMode && canEdit;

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
  // Live has priority over cues: fixtures it holds get a small "L" in both Live and Preview.
  const liveHeld = useLiveHeldIds();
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

  const roomCommands = useMemo<RoomCommands>(() => {
    const setRoom = (change: (list: RoomObject[]) => RoomObject[]) =>
      queryClient.setQueryData<RoomObject[]>(rigKeys.room, (current) =>
        change(current ?? []).sort((a, b) => a.order - b.order),
      );
    return {
      create: async (inputs) => {
        const { objects } = await client.command(roomCreate, { objects: inputs });
        setRoom((list) => [...list, ...objects]);
        return objects;
      },
      move: async (moves) => {
        await client.command(roomMove, { moves: moves });
        const byId = new Map(moves.map((m) => [m.id, m]));
        setRoom((list) =>
          list.map((o) => {
            const m = byId.get(o.id);
            return m
              ? {
                  ...o,
                  x: m.x ?? o.x,
                  y: m.y ?? o.y,
                  rotationDeg: m.rotationDeg ?? o.rotationDeg,
                }
              : o;
          }),
        );
      },
      update: async (updates) => {
        const { objects } = await client.command(roomUpdate, { updates: updates });
        const byId = new Map<string, RoomObject>(objects.map((o) => [o.id, o]));
        setRoom((list) => list.map((o) => byId.get(o.id) ?? o));
      },
      remove: async (ids) => {
        await client.command(roomDelete, { ids: ids });
        const gone = new Set(ids);
        setRoom((list) => list.filter((o) => !gone.has(o.id)));
      },
    };
  }, [client, queryClient]);

  const onRoomError = useCallback(
    (error: unknown) => {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
      void queryClient.invalidateQueries({ queryKey: rigKeys.room });
    },
    [queryClient, t, toast],
  );

  // Objects that no longer exist drop out of the room selection.
  useEffect(() => {
    if (roomQuery.data) {
      const ids = new Set<string>(roomQuery.data.map((o) => o.id));
      setRoomSelection((current) =>
        current.every((id) => ids.has(id)) ? current : current.filter((id) => ids.has(id)),
      );
    }
  }, [roomQuery.data]);

  const toggleRoomMode = () => {
    setRoomMode((on) => !on);
    setRoomTool('select');
    setRoomSelection([]);
    setMenu(null);
  };

  const selectedRoom = useMemo(
    () => roomObjects.filter((o) => roomSelection.includes(o.id)),
    [roomObjects, roomSelection],
  );

  const history = useHistory();
  const undoSummary = history.data?.undo[0]?.summary ?? null;
  const redoSummary = history.data?.redo[0]?.summary ?? null;
  const doHistory = (kind: 'undo' | 'redo') => {
    const run = async () => {
      const out = await client.command(kind === 'undo' ? undoCommand : redoCommand, { steps: 1 });
      const summary = out.entries[0]?.summary;
      toast.push({
        kind: 'info',
        message: summary
          ? t(kind === 'undo' ? 'plan.room.undone' : 'plan.room.redone', { summary })
          : t('plan.room.nothingToDo'),
      });
      await Promise.all(
        [rigKeys.room, queryKeys.history].map((key) =>
          queryClient.invalidateQueries({ queryKey: key }),
        ),
      );
    };
    run().catch(onRoomError);
  };
  const onRoomKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      !roomActive ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement
    ) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === 'z' || key === 'y') {
        event.preventDefault();
        doHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
      }
    }
  };

  const menuItems = (id: string): ContextMenuItem[] => {
    const target = roomObjects.find((o) => o.id === id);
    const editor = canvas.current?.room;
    if (!target || !editor) return [];
    const ids = roomSelection.includes(id) ? roomSelection : [id];
    const all = roomObjects.filter((o) => ids.includes(o.id));
    const locked = all.every((o) => o.locked);
    return [
      { id: 'rename', label: t('plan.room.menu.rename'), onSelect: () => setRenaming(target) },
      {
        id: 'duplicate',
        label: t('plan.room.menu.duplicate'),
        shortcut: 'Ctrl+D',
        onSelect: () => void editor.duplicate(ids),
      },
      {
        id: 'delete',
        label: t('plan.room.menu.delete'),
        shortcut: 'Del',
        disabled: locked,
        onSelect: () => void editor.remove(ids),
      },
      {
        id: 'front',
        label: t('plan.room.menu.front'),
        separatorBefore: true,
        onSelect: () => void editor.order(ids, 'front'),
      },
      {
        id: 'forward',
        label: t('plan.room.menu.forward'),
        shortcut: ']',
        onSelect: () => void editor.order(ids, 'forward'),
      },
      {
        id: 'backward',
        label: t('plan.room.menu.backward'),
        shortcut: '[',
        onSelect: () => void editor.order(ids, 'backward'),
      },
      {
        id: 'back',
        label: t('plan.room.menu.back'),
        onSelect: () => void editor.order(ids, 'back'),
      },
      {
        id: 'lock',
        label: locked ? t('plan.room.menu.unlock') : t('plan.room.menu.lock'),
        separatorBefore: true,
        onSelect: () => void editor.setLocked(ids, !locked),
      },
    ];
  };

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
  const liveHeldHere = placed.filter((f) => liveHeld.has(f.id)).length;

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
    <div
      className={styles.root}
      data-mode={mode}
      data-room-active={roomActive ? 'true' : undefined}
      onKeyDown={onRoomKeyDown}
    >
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
        <LiveHeldChip count={liveHeldHere} testId="plan-live-held" />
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
          aria-pressed={drawerOpen && !roomActive}
          disabled={roomActive}
          onClick={() => setDrawerOpen((open) => !open)}
        >
          {t('plan.unplaced.toggle', { count: unplaced.length })}
        </Button>
        {canEdit ? (
          <Button
            variant="ghost"
            aria-pressed={roomMode}
            title={t('plan.room.toggleHint')}
            data-testid="plan-room-toggle"
            onClick={toggleRoomMode}
          >
            <RoomIcon />
            {t('plan.room.toggle')}
          </Button>
        ) : null}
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

      <PlanToolbar
        points={selectedPoints}
        canEdit={canEdit}
        onApply={(points) => void canvas.current?.commitPositions(points)}
      />

      {roomActive ? (
        <RoomPalette
          tool={roomTool}
          onTool={(next) => {
            canvas.current?.room.cancelPolyline();
            setRoomTool(next);
          }}
          undoSummary={undoSummary}
          redoSummary={redoSummary}
          onUndo={() => doHistory('undo')}
          onRedo={() => doHistory('redo')}
        />
      ) : null}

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
          liveHeld={liveHeld}
          mode={mode}
          label={t('plan.canvasLabel')}
          plan={planData}
          fixtures={placed}
          profiles={profilesById}
          selection={selection}
          onSelect={(ids) => {
            fixtureSelection.set(ids);
            if (ids.length > 0) setRoomSelection([]);
          }}
          room={{
            objects: roomObjects,
            active: roomActive,
            tool: roomTool,
            selection: roomSelection,
            onSelect: (ids) => {
              setRoomSelection(ids);
              if (ids.length > 0) fixtureSelection.clear();
              setMenu(null);
            },
            commands: roomCommands,
            onPlaced: (created, keep) => {
              if (created.some((o) => o.type === 'person' || o.type === 'label')) {
                setFocusName((n) => n + 1);
              }
              if (!keep) setRoomTool('select');
            },
            onLeaveTool: () => setRoomTool('select'),
            onError: onRoomError,
            baseName: (type) =>
              t(type === 'person' ? 'plan.room.defaultName.person' : 'plan.room.defaultName.label'),
            onContextMenu: ({ x, y, id }) => {
              if (!id) {
                setMenu(null);
                return;
              }
              if (!roomSelection.includes(id)) setRoomSelection([id]);
              fixtureSelection.clear();
              setMenu({ x, y, id });
            },
          }}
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
        {roomActive && canvas.current ? (
          <RoomPanel
            selected={selectedRoom}
            total={roomObjects.length}
            editor={canvas.current.room}
            update={(updates) => roomCommands.update(updates)}
            focusName={focusName}
          />
        ) : null}
        {drawerOpen && !roomActive ? (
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

      <PlanLookReadout fixtures={placed} store={looks} liveHeld={liveHeld} />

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

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={t('plan.room.menu.label')}
          items={menuItems(menu.id)}
          onClose={() => setMenu(null)}
        />
      ) : null}
      <PromptDialog
        open={renaming !== null}
        onOpenChange={(open) => {
          if (!open) setRenaming(null);
        }}
        title={t('plan.room.menu.rename')}
        label={t('plan.room.panel.name')}
        initialValue={renaming?.name ?? ''}
        confirmLabel={t('plan.room.menu.rename')}
        optional
        onSubmit={(name) => {
          const target = renaming;
          setRenaming(null);
          if (!target) return;
          void roomCommands
            .update([
              {
                id: target.id,
                name,
                ...(target.type === 'label' ? { widthM: labelWidth(name, target.depthM) } : {}),
              },
            ])
            .catch(onRoomError);
        }}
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
