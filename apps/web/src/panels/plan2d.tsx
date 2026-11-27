import {
  BeaconError,
  fixtureMove,
  groupDelete,
  groupIconMove,
  groupIconRemove,
  groupUpdate,
  roomCreate,
  roomDelete,
  roomMove,
  redo as redoCommand,
  roomUpdate,
  undo as undoCommand,
  venuePlanSchema,
  venueSetPlan,
} from '@beacon/core';
import type { Fixture, Group, RoomObject } from '@beacon/core';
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
import { useGroupIcons } from '../api/group-icons.js';
import { useGroups, useProgramAction, useProgramRun } from '../api/program.js';
import { usePlanLooks } from '../api/plan-looks.js';
import { useLiveHeldIds } from '../api/live-holds.js';
import { useCan, useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { arrangeGrid, calibrateBackground } from '../lib/plan/edit.js';
import type { PlanPoint } from '../lib/plan/edit.js';
import type { PlanTool } from '../lib/plan/controller.js';
import type { IconCommands } from '../lib/plan/icon-editor.js';
import type { RoomCommands, RoomTool } from '../lib/plan/room-editor.js';
import type { Vec2 } from '../lib/plan/geometry.js';
import { isUnplaced } from '../lib/plan/glyph.js';
import type { MoveEntry } from '../lib/plan/move-sender.js';
import { applyMovesToFixtures, rigKeys } from '../lib/rig-cache.js';
import { queryKeys } from '../lib/changes.js';
import { groupFixtures, holdsFixture, withFixtures, withoutFixtures } from '../lib/groups.js';
import type { PlanIconItem } from '../lib/plan/icons.js';
import { stageArea } from '../lib/plan/framing.js';
import { roomClipboard } from '../state/room-clipboard.js';
import { labelWidth } from '../lib/plan/room-geometry.js';
import { fixtureSelection, useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { ConfirmDialog, PromptDialog } from '../ui/dialog.js';
import { LiveHeldChip } from '../ui/live-held-chip.js';
import { useToast } from '../ui/toast.js';
import panel from '../ui/panel.module.css';
import {
  BoxSelectIcon,
  FitIcon,
  GearIcon,
  HandIcon,
  PlanIcon,
  UnplacedIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './plan/icons.js';
import { PlanLookReadout } from './plan/look-readout.js';
import { PlanCanvas } from './plan/plan-canvas.js';
import type { PlanCanvasHandle } from './plan/plan-canvas.js';
import { PlanSettingsDialog } from './plan/plan-settings.js';
import { SceneSettingsDialog } from './scene/scene-settings-dialog.js';
import { PlanToolbar } from './plan/plan-toolbar.js';
import { PlanViewLabel } from './plan/plan-view-label.js';
import { RoomIcon } from './plan/room-icons.js';
import { RoomPalette } from './plan/room-palette.js';
import { RoomPanel } from './plan/room-panel.js';
import { UnplacedDrawer } from './plan/unplaced-drawer.js';
import { useFixtureMenu } from './fixture-menu.js';
import { GroupColorDialog } from './groups.js';
import { definePanel } from './panel-definition.js';
import styles from './plan2d.module.css';

const NO_OBJECTS: readonly RoomObject[] = [];
/** How long the "turn on Edit layout" hint stays quiet after it was shown (ms). */
const LAYOUT_HINT_COOLDOWN_MS = 4000;

/** The 2D Plan: top-down positions of every fixture (SPEC §10.2). */
function Plan2dPanel() {
  const { t } = useTranslation();
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const can = useCan();
  const hasEdit = can('patch.edit');
  const plan = usePlan();
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const selection = useFixtureSelection();
  const canvas = useRef<PlanCanvasHandle>(null);
  const [tool, setTool] = useState<PlanTool>('box');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sceneOpen, setSceneOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [calibration, setCalibration] = useState<Vec2[] | null>(null);
  const [calibrationAsk, setCalibrationAsk] = useState<Vec2[] | null>(null);
  /** Fixtures dropped from the drawer this session count as placed even at exactly (0, 0, 0). */
  const [placedHere, setPlacedHere] = useState<ReadonlySet<string>>(new Set());

  // Edit layout is the one mode that moves things: fixtures and room objects (set pieces) are
  // selected, dragged, drawn and arranged only in it, so normal use during a service cannot
  // move anything by accident. Outside it the plan only selects, pans and zooms.
  const roomQuery = useRoomObjects();
  const roomObjects = roomQuery.data ?? NO_OBJECTS;
  const [layoutMode, setLayoutMode] = useState(false);
  const [roomTool, setRoomTool] = useState<RoomTool>('select');
  const [roomSelection, setRoomSelection] = useState<string[]>([]);
  const [focusName, setFocusName] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [renaming, setRenaming] = useState<RoomObject | null>(null);
  // Group icons: picked in Edit layout, the menu of one, and the dialogs it opens.
  const [iconSelection, setIconSelection] = useState<string[]>([]);
  const [iconMenu, setIconMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [iconDialog, setIconDialog] = useState<{
    kind: 'rename' | 'color' | 'delete';
    group: Group;
  } | null>(null);
  const layoutActive = layoutMode && hasEdit;
  // Losing the right to edit leaves Edit layout.
  useEffect(() => {
    if (!hasEdit) setLayoutMode(false);
  }, [hasEdit]);
  // Moving fixtures outside Edit layout is refused; say why, but at most once in a while.
  const lastHint = useRef(-Infinity);
  const onBlocked = useCallback(() => {
    if (!hasEdit) return;
    const now = Date.now();
    if (now - lastHint.current < LAYOUT_HINT_COOLDOWN_MS) return;
    lastHint.current = now;
    toast.push({ kind: 'info', message: t('plan.layout.blocked') });
  }, [hasEdit, t, toast]);

  // What the plan shows follows what you are editing (SPEC §5.4): the output for the Live tab,
  // a cue's look for a selected cue, the blind values on top of the output when blind.
  const lookState = usePlanLooks();
  const { view: planView } = lookState;
  const previewing = planView.previewing;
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

  // Edit layout: send fixtures back to the Unplaced drawer (position 0, 0, 0) in one command.
  const unplace = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      send(ids.map((id) => ({ id, position: { x: 0, y: 0, z: 0 } })))
        .then(() => {
          setPlacedHere((current) => new Set([...current].filter((id) => !ids.includes(id))));
          toast.push({
            kind: 'success',
            message: t('plan.unplaced.done', { count: ids.length }),
          });
        })
        .catch(onSendError);
    },
    [send, onSendError, t, toast],
  );
  // The right-click menu of fixtures (SPEC §10.2); the plan is where it can also unplace them.
  const placedIds = useMemo(() => placed.map((f) => f.id), [placed]);
  const groupIcons = useGroupIcons();
  const fixtureMenu = useFixtureMenu({
    universe: placedIds,
    ...(layoutActive ? { onUnplace: unplace } : {}),
    // A group made from the plan's menu gets its icon right away, above its fixtures.
    ...(hasEdit
      ? {
          onGroupCreated: (group: Group, ids: readonly string[]) => {
            groupIcons.place(group, ids).catch((error: unknown) => {
              toast.push({ kind: 'error', message: errorMessage(t, error) });
            });
          },
        }
      : {}),
  });

  // ---- group icons ---------------------------------------------------------------------------
  const groupsQuery = useGroups();
  const runProgram = useProgramRun();
  const programAction = useProgramAction();
  const groupList = useMemo<readonly Group[]>(
    () => (Array.isArray(groupsQuery.data) ? groupsQuery.data : []),
    [groupsQuery.data],
  );
  const existingFixtures = useMemo(() => new Set((all ?? []).map((f) => f.id as string)), [all]);
  const iconItems = useMemo<PlanIconItem[]>(
    () =>
      groupList.flatMap((group) =>
        group.planIcon
          ? [
              {
                id: group.id,
                name: group.name,
                color: group.color,
                x: group.planIcon.x,
                y: group.planIcon.y,
                fixtureIds: groupFixtures(group, groupList, existingFixtures),
              },
            ]
          : [],
      ),
    [groupList, existingFixtures],
  );
  // Icons that are no longer on the plan drop out of the selection.
  useEffect(() => {
    const ids = new Set(iconItems.map((i) => i.id));
    setIconSelection((current) =>
      current.every((id) => ids.has(id)) ? current : current.filter((id) => ids.has(id)),
    );
  }, [iconItems]);
  const iconCommands = useMemo<IconCommands>(
    () => ({
      move: async (moves) => {
        await client.command(groupIconMove, {
          moves: moves.map((m) => ({ groupId: m.id, x: m.x, y: m.y })),
        });
        const byId = new Map(moves.map((m) => [m.id, m]));
        queryClient.setQueryData<Group[]>(queryKeys.groups, (list) =>
          list?.map((g) => {
            const m = byId.get(g.id);
            return m ? { ...g, planIcon: { x: m.x, y: m.y } } : g;
          }),
        );
      },
      remove: async (ids) => {
        await client.command(groupIconRemove, { groupIds: ids });
        const gone = new Set(ids);
        queryClient.setQueryData<Group[]>(queryKeys.groups, (list) =>
          list?.map((g) => {
            if (!gone.has(g.id)) return g;
            const { planIcon: _icon, ...rest } = g;
            return rest;
          }),
        );
      },
    }),
    [client, queryClient],
  );
  const onIconError = useCallback(
    (error: unknown) => {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.groups });
    },
    [queryClient, t, toast],
  );
  /** Select a group's fixtures (Shift or Ctrl adds them to the selection). */
  const selectGroup = useCallback(
    (id: string, additive: boolean) => {
      const group = groupList.find((g) => g.id === id);
      if (!group) return;
      const members = groupFixtures(group, groupList, existingFixtures);
      if (additive) fixtureSelection.add(members);
      else fixtureSelection.set(members);
    },
    [groupList, existingFixtures],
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

  const toggleLayoutMode = () => {
    // The drawer opens with the mode when fixtures are waiting to be placed.
    if (!layoutMode) setDrawerOpen(unplaced.length > 0);
    setLayoutMode((on) => !on);
    setRoomTool('select');
    setRoomSelection([]);
    setIconSelection([]);
    setMenu(null);
    setIconMenu(null);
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
        [rigKeys.room, rigKeys.fixtures, queryKeys.groups, queryKeys.history].map((key) =>
          queryClient.invalidateQueries({ queryKey: key }),
        ),
      );
    };
    run().catch(onRoomError);
  };
  const onRoomKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      !layoutActive ||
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
        id: 'copy',
        label: t('plan.room.menu.copy'),
        shortcut: 'Ctrl+C',
        separatorBefore: true,
        onSelect: () => void editor.copy(ids),
      },
      {
        id: 'paste',
        label: t('plan.room.menu.paste'),
        shortcut: 'Ctrl+V',
        disabled: roomClipboard.get() === null,
        onSelect: () => void editor.paste(),
      },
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

  /** The right-click menu of a group icon (SPEC §10.2). */
  const iconMenuItems = (id: string): ContextMenuItem[] => {
    const group = groupList.find((g) => g.id === id);
    if (!group) return [];
    const editGroups = can('program.edit');
    const chosen = [...selection];
    const addable = chosen.filter((f) => !holdsFixture(group, f));
    const removable = chosen.filter((f) => holdsFixture(group, f));
    const fixturesText = (n: number): string => t('fixtureClip.fixtureCount', { count: n });
    const items: ContextMenuItem[] = [
      {
        id: 'select',
        label: t('plan.icon.menu.select'),
        onSelect: () => selectGroup(group.id, false),
      },
    ];
    if (editGroups) {
      items.push(
        {
          id: 'rename',
          label: t('plan.icon.menu.rename'),
          separatorBefore: true,
          onSelect: () => setIconDialog({ kind: 'rename', group }),
        },
        {
          id: 'color',
          label: t('plan.icon.menu.color'),
          onSelect: () => setIconDialog({ kind: 'color', group }),
        },
        {
          id: 'add',
          label: t('plan.icon.menu.addSelected'),
          separatorBefore: true,
          ...(addable.length === 0
            ? {
                disabled: true,
                title: t(
                  chosen.length === 0
                    ? 'plan.icon.menu.reason.noSelection'
                    : 'plan.icon.menu.reason.alreadyIn',
                ),
              }
            : {}),
          onSelect: () => {
            void programAction(groupUpdate, {
              groupId: group.id,
              members: withFixtures(group, addable),
            }).then((out) => {
              if (out) {
                toast.push({
                  kind: 'success',
                  message: t('fixtureMenu.addedToGroup', {
                    fixtures: fixturesText(addable.length),
                    group: group.name,
                  }),
                });
              }
            });
          },
        },
        {
          id: 'remove',
          label: t('plan.icon.menu.removeSelected'),
          ...(removable.length === 0
            ? {
                disabled: true,
                title: t(
                  chosen.length === 0
                    ? 'plan.icon.menu.reason.noSelection'
                    : 'plan.icon.menu.reason.notIn',
                ),
              }
            : {}),
          onSelect: () => {
            void programAction(groupUpdate, {
              groupId: group.id,
              members: withoutFixtures(group, new Set(removable)),
            }).then((out) => {
              if (out) {
                toast.push({
                  kind: 'success',
                  message: t('fixtureMenu.removedFromGroup', {
                    fixtures: fixturesText(removable.length),
                    group: group.name,
                  }),
                });
              }
            });
          },
        },
      );
    }
    if (hasEdit) {
      items.push({
        id: 'plan',
        label: t('plan.icon.menu.removeFromPlan'),
        separatorBefore: true,
        onSelect: () => {
          setIconSelection((current) => current.filter((x) => x !== group.id));
          groupIcons.remove([group.id]).catch(onIconError);
        },
      });
    }
    if (editGroups) {
      items.push({
        id: 'delete',
        label: t('plan.icon.menu.delete'),
        onSelect: () => setIconDialog({ kind: 'delete', group }),
      });
    }
    return items;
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
    // Into the upstage-left corner of the stage (the plan's default area without one).
    const area = stageArea(roomObjects, planData);
    const columns = Math.max(1, Math.floor((area.widthM - 2) / spacing) + 1);
    const corner = { x: area.x - area.widthM / 2 + 1, y: area.y + area.depthM / 2 - 1 };
    const points = arrangeGrid(
      unplaced.map((f) => ({ id: f.id, ...corner })),
      { columns, spacingX: spacing, spacingY: spacing },
    );
    markPlaced(points.map((p) => p.id));
    void canvas.current?.commitPositions(points);
  };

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
      data-mode={previewing ? 'preview' : 'live'}
      data-layout-active={layoutActive ? 'true' : undefined}
      onKeyDown={onRoomKeyDown}
    >
      <div className={styles.header}>
        <PlanViewLabel view={planView} testId="plan-view-label" />
        <LiveHeldChip count={liveHeldHere} testId="plan-live-held" />
        {selection.length > 0 && !layoutActive ? (
          <span className={styles.count} data-testid="plan-selected-count">
            {t('plan.selected', { count: selection.length })}
          </span>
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
          className={styles.compact}
          aria-label={t('plan.zoomOut')}
          title={t('plan.zoomOut')}
          onClick={() => canvas.current?.zoomBy(1 / 1.4)}
        >
          <ZoomOutIcon />
        </Button>
        <Button
          variant="ghost"
          className={styles.compact}
          aria-label={t('plan.zoomIn')}
          title={t('plan.zoomIn')}
          onClick={() => canvas.current?.zoomBy(1.4)}
        >
          <ZoomInIcon />
        </Button>
        <Button
          variant="ghost"
          className={styles.compact}
          aria-label={t('plan.fit')}
          title={t('plan.fit')}
          onClick={() => canvas.current?.fit()}
        >
          <FitIcon />
        </Button>
        {layoutActive && unplaced.length > 0 ? (
          <Button
            variant="ghost"
            className={styles.compact}
            aria-pressed={drawerOpen}
            aria-label={t('plan.unplaced.toggle', { count: unplaced.length })}
            title={t('plan.unplaced.toggle', { count: unplaced.length })}
            onClick={() => setDrawerOpen((open) => !open)}
          >
            <UnplacedIcon />
            {unplaced.length}
          </Button>
        ) : null}
        {hasEdit ? (
          <Button
            variant="ghost"
            className={styles.layoutToggle}
            aria-pressed={layoutActive}
            title={t('plan.layout.toggleHint')}
            data-testid="plan-layout-toggle"
            onClick={toggleLayoutMode}
          >
            <RoomIcon />
            {t('plan.layout.toggle')}
          </Button>
        ) : null}
        {hasEdit ? (
          <Button
            variant="ghost"
            className={styles.compact}
            aria-label={t('plan.settings.open')}
            title={t('plan.settings.open')}
            onClick={() => setSettingsOpen(true)}
          >
            <GearIcon />
          </Button>
        ) : null}
      </div>

      {layoutActive ? (
        <PlanToolbar
          points={selectedPoints}
          canEdit
          onApply={(points) => void canvas.current?.commitPositions(points)}
        />
      ) : null}

      {layoutActive ? (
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

      <div
        className={`${styles.body} ${previewing ? styles.bodyPreview : ''} ${layoutActive ? styles.bodyLayout : ''}`}
      >
        <PlanCanvas
          ref={canvas}
          looks={looks}
          liveHeld={liveHeld}
          mode={previewing ? 'preview' : 'live'}
          label={t('plan.canvasLabel')}
          plan={planData}
          fixtures={placed}
          profiles={profilesById}
          selection={selection}
          onSelect={(ids) => fixtureSelection.set(ids)}
          room={{
            objects: roomObjects,
            active: layoutActive,
            tool: roomTool,
            selection: roomSelection,
            onSelect: (ids) => {
              setRoomSelection(ids);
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
            onNotify: ({ kind, count }) =>
              toast.push({
                kind: 'success',
                message: t(kind === 'copied' ? 'plan.room.copied' : 'plan.room.pasted', { count }),
              }),
            onError: onRoomError,
            baseName: (type) =>
              t(type === 'person' ? 'plan.room.defaultName.person' : 'plan.room.defaultName.label'),
            onContextMenu: ({ x, y, id }) => {
              if (!id) {
                setMenu(null);
                return;
              }
              if (!roomSelection.includes(id)) {
                setRoomSelection([id]);
                fixtureSelection.clear();
              }
              setMenu({ x, y, id });
            },
          }}
          icons={{
            items: iconItems,
            selection: iconSelection,
            onSelect: (ids) => {
              setIconSelection(ids);
              setMenu(null);
              setIconMenu(null);
            },
            onActivate: selectGroup,
            commands: iconCommands,
            onError: onIconError,
            onContextMenu: ({ x, y, id }) => {
              setMenu(null);
              setIconMenu({ x, y, id });
            },
          }}
          canEdit={layoutActive}
          onFixtureMenu={({ x, y, id }) => {
            setMenu(null);
            setIconMenu(null);
            // A right-click on a fixture outside the selection selects just it (room objects
            // selected in Edit layout let go), as in a file manager.
            if (id !== null && !selection.includes(id)) setRoomSelection([]);
            fixtureMenu.openAt(x, y, id ?? undefined);
          }}
          onBlocked={onBlocked}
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
        {layoutActive && canvas.current ? (
          <RoomPanel
            selected={selectedRoom}
            total={roomObjects.length}
            editor={canvas.current.room}
            update={(updates) => roomCommands.update(updates)}
            focusName={focusName}
          />
        ) : null}
        {drawerOpen && layoutActive && unplaced.length > 0 ? (
          <UnplacedDrawer
            fixtures={unplaced}
            selection={selection}
            canEdit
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
        stage={stageArea(roomObjects, planData)}
      />

      {fixtureMenu.menu}
      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={t('plan.room.menu.label')}
          items={menuItems(menu.id)}
          onClose={() => setMenu(null)}
        />
      ) : null}
      {iconMenu ? (
        <ContextMenu
          x={iconMenu.x}
          y={iconMenu.y}
          label={t('plan.icon.menu.label')}
          items={iconMenuItems(iconMenu.id)}
          onClose={() => setIconMenu(null)}
        />
      ) : null}
      <PromptDialog
        open={iconDialog?.kind === 'rename'}
        onOpenChange={(open) => {
          if (!open) setIconDialog(null);
        }}
        title={t('plan.icon.rename.title')}
        label={t('groups.name')}
        initialValue={iconDialog?.group.name ?? ''}
        confirmLabel={t('plan.icon.menu.rename')}
        onSubmit={(name) => {
          const group = iconDialog?.group;
          setIconDialog(null);
          if (group && name.trim() !== '' && name.trim() !== group.name) {
            void programAction(groupUpdate, { groupId: group.id, name: name.trim() });
          }
        }}
      />
      <GroupColorDialog
        group={iconDialog?.kind === 'color' ? iconDialog.group : null}
        onClose={() => setIconDialog(null)}
      />
      <ConfirmDialog
        open={iconDialog?.kind === 'delete'}
        onOpenChange={(open) => {
          if (!open) setIconDialog(null);
        }}
        title={t('groups.deleteTitle', { name: iconDialog?.group.name ?? '' })}
        message={t('groups.deleteMessage')}
        confirmLabel={t('groups.delete')}
        danger
        onConfirm={() => {
          const group = iconDialog?.group;
          setIconDialog(null);
          if (!group) return;
          runProgram(groupDelete, { groupId: group.id })
            .then(() =>
              toast.push({ kind: 'success', message: t('groups.deleted', { name: group.name }) }),
            )
            .catch((error: unknown) =>
              toast.push({ kind: 'error', message: errorMessage(t, error) }),
            );
        }}
      />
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
