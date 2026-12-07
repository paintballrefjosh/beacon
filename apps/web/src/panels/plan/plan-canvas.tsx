import type { Fixture, FixtureProfile, RoomObject, VenuePlan } from '@beacon/core';
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PlanController } from '../../lib/plan/controller.js';
import type { PlanItem, PlanTool } from '../../lib/plan/controller.js';
import type { PlanPoint } from '../../lib/plan/edit.js';
import { fitView } from '../../lib/plan/geometry.js';
import type { Vec2 } from '../../lib/plan/geometry.js';
import { contentBounds } from '../../lib/plan/framing.js';
import { glyphFor, labelFor } from '../../lib/plan/glyph.js';
import type { FixtureLookStore } from '../../lib/plan/look-store.js';
import { IconEditor } from '../../lib/plan/icon-editor.js';
import type { IconCommands } from '../../lib/plan/icon-editor.js';
import type { IconsScene, RenderIcon } from '../../lib/plan/icon-render.js';
import type { PlanIconItem } from '../../lib/plan/icons.js';
import { RoomEditor } from '../../lib/plan/room-editor.js';
import type { RoomCommands, RoomTool } from '../../lib/plan/room-editor.js';
import { MoveSender } from '../../lib/plan/move-sender.js';
import type { MoveSend } from '../../lib/plan/move-sender.js';
import { FALLBACK_THEME, drawPlan, readTheme } from '../../lib/plan/render.js';
import type { PlanTheme, RenderFixture } from '../../lib/plan/render.js';
import { beamOf, beamRanges } from '../../lib/plan/visual.js';
import type { BeamRanges } from '../../lib/plan/visual.js';
import styles from './plan-canvas.module.css';

export interface PlanCanvasHandle {
  fit(): void;
  zoomBy(factor: number): void;
  /** Move fixtures to explicit plan positions (optimistic, sent and undo-coalesced). */
  commitPositions(points: readonly PlanPoint[]): Promise<void>;
  /** The plan point under a client (page) coordinate, or `null` when outside the canvas. */
  clientToWorld(clientX: number, clientY: number): Vec2 | null;
  /** The plan point at the middle of the visible area. */
  center(): Vec2;
  /** Snap a plan point to the grid when snapping is enabled. */
  snapped(point: Vec2, bypass?: boolean): Vec2;
  /** The room object editor (actions for the context menu and the properties panel). */
  room: RoomEditor;
  /** The group icon editor (removing an icon from the plan, for the context menu). */
  icons: IconEditor;
}

/** Group icons on the plan (SPEC §10.2): what to draw and how clicks and edits reach the app. */
export interface PlanIconsProps {
  /** The groups that are shown on the plan, in drawing order. */
  items: readonly PlanIconItem[];
  /** The icons picked in Edit layout. */
  selection: readonly string[];
  onSelect: (ids: string[]) => void;
  /** Outside Edit layout a click on an icon: select the group's fixtures (`additive`: add). */
  onActivate: (id: string, additive: boolean) => void;
  commands: IconCommands;
  onError: (error: unknown) => void;
  /** The context menu was asked for at a client point, over an icon. */
  onContextMenu: (at: { x: number; y: number; id: string }) => void;
}

/** Room objects on the plan (SPEC §10.2): what to draw and how editing reaches the server. */
export interface PlanRoomProps {
  /** The objects, in drawing order. */
  objects: readonly RoomObject[];
  /** Edit layout: objects can be selected, drawn and changed, together with the fixtures. */
  active: boolean;
  tool: RoomTool;
  selection: readonly string[];
  onSelect: (ids: string[]) => void;
  commands: RoomCommands;
  /** A placement finished; `keep` is true when Shift was held. */
  onPlaced: (created: readonly RoomObject[], keep: boolean) => void;
  onLeaveTool: () => void;
  /** Objects were copied or pasted (for a toast). */
  onNotify?: (event: { kind: 'copied' | 'pasted'; count: number }) => void;
  onError: (error: unknown) => void;
  baseName: RoomHostNames;
  /** The context menu was asked for at a client point, over an object (or over nothing). */
  onContextMenu: (at: { x: number; y: number; id: string | null }) => void;
}

export type RoomHostNames = (type: RoomObject['type']) => string;

export interface PlanCanvasProps {
  plan: VenuePlan;
  /** The fixtures to draw (placed ones). */
  fixtures: readonly Fixture[];
  profiles: ReadonlyMap<string, FixtureProfile>;
  selection: readonly string[];
  onSelect: (ids: string[]) => void;
  /**
   * Edit layout is on: fixtures can be dragged, nudged and turned. Off, the plan only selects
   * (a drag, even from a fixture, draws a selection box).
   */
  canEdit: boolean;
  /** A key or action tried to move fixtures outside Edit layout and was refused (show a hint). */
  onBlocked?: () => void;
  tool: PlanTool;
  /** Sends a `fixture.move` batch. */
  send: MoveSend;
  onSendError: (error: unknown) => void;
  /** URL of the background image, if the plan has one. */
  backgroundUrl: string | null;
  /** While set, clicks pick calibration points instead of selecting. */
  calibration: { points: readonly Vec2[]; onPick: (point: Vec2) => void } | null;
  /** Accessible name of the canvas. */
  label: string;
  /**
   * What the fixtures are doing (Live) or would do (Preview). The canvas redraws when the
   * store changes, without React re-rendering. `null` draws plain static symbols.
   */
  looks?: FixtureLookStore | null;
  /** Fixtures Live holds values on: drawn with a small "L" mark, in Live and in Preview. */
  liveHeld?: ReadonlySet<string>;
  /** `live` or `preview`; exposed as `data-mode` for styling and tests. */
  mode?: 'live' | 'preview';
  /** Room objects (set pieces); absent draws none. */
  room?: PlanRoomProps;
  /** Group icons; absent draws none. */
  icons?: PlanIconsProps;
  /**
   * The context menu was asked for a fixture at a client point: a right-click on `id`, or (`id`
   * is `null`) the context-menu key / Shift+F10, which opens it for the selection.
   */
  onFixtureMenu?: (at: { x: number; y: number; id: string | null }) => void;
}

const DEFAULT_RANGES: BeamRanges = beamRanges(undefined);

/**
 * The drawing surface of the 2D plan: a DPR-aware canvas redrawn only when something changed
 * (batched with requestAnimationFrame), plus the pointer, wheel and keyboard wiring for the
 * {@link PlanController}.
 */
export const PlanCanvas = forwardRef<PlanCanvasHandle, PlanCanvasProps>(
  function PlanCanvas(props, ref) {
    const { t } = useTranslation();
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const wrapRef = useRef<HTMLDivElement>(null);
    const propsRef = useRef(props);
    propsRef.current = props;
    const selectionRef = useRef<readonly string[]>(props.selection);
    selectionRef.current = props.selection;
    const roomSelectionRef = useRef<readonly string[]>(props.room?.selection ?? []);
    roomSelectionRef.current = props.room?.selection ?? [];
    const iconSelectionRef = useRef<readonly string[]>(props.icons?.selection ?? []);
    iconSelectionRef.current = props.icons?.selection ?? [];
    const [image, setImage] = useState<HTMLImageElement | null>(null);
    const imageRef = useRef<HTMLImageElement | null>(null);
    imageRef.current = image;
    const themeRef = useRef<PlanTheme>(FALLBACK_THEME);
    const rafRef = useRef(0);
    const drawRef = useRef<() => void>(() => undefined);
    const controllerRef = useRef<PlanController | null>(null);
    const fittedRef = useRef(false);
    /** The Space bar is held over the canvas: a drag pans, whatever the tool. */
    const spaceRef = useRef(false);

    const items = useMemo<PlanItem[]>(
      () =>
        props.fixtures.map((fixture) => ({
          id: fixture.id,
          x: fixture.position.x,
          y: fixture.position.y,
          yaw: fixture.rotation.z,
          glyph: glyphFor(fixture, props.profiles.get(fixture.profileId)),
        })),
      [props.fixtures, props.profiles],
    );
    const itemsRef = useRef(items);
    itemsRef.current = items;
    /** Pan and tilt travel per fixture, from the profile's physical data (else 540°/270°). */
    const ranges = useMemo(() => {
      const next = new Map<string, BeamRanges>();
      for (const fixture of props.fixtures) {
        next.set(fixture.id, beamRanges(props.profiles.get(fixture.profileId)));
      }
      return next;
    }, [props.fixtures, props.profiles]);
    const rangesRef = useRef(ranges);
    rangesRef.current = ranges;

    const schedule = () => {
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        drawRef.current();
      });
    };
    const scheduleRef = useRef(schedule);
    scheduleRef.current = schedule;

    const sender = useMemo(
      () =>
        new MoveSender((moves) => propsRef.current.send(moves), {
          onError: (error) => propsRef.current.onSendError(error),
        }),
      [],
    );

    const iconEditor = useMemo(
      () =>
        new IconEditor({
          items: () => propsRef.current.icons?.items ?? [],
          selection: () => iconSelectionRef.current,
          select: (ids) => {
            iconSelectionRef.current = ids;
            propsRef.current.icons?.onSelect(ids);
            scheduleRef.current();
          },
          canEdit: () => propsRef.current.canEdit,
          view: () => (controllerRef.current as PlanController).view,
          changed: () => scheduleRef.current(),
          commands: {
            move: (moves) => propsRef.current.icons!.commands.move(moves),
            remove: (ids) => propsRef.current.icons!.commands.remove(ids),
          },
          activate: (id, additive) => propsRef.current.icons?.onActivate(id, additive),
          error: (error) => propsRef.current.icons?.onError(error),
        }),
      [],
    );
    useEffect(() => () => iconEditor.dispose(), [iconEditor]);

    const roomEditor = useMemo(
      () =>
        new RoomEditor({
          objects: () => propsRef.current.room?.objects ?? [],
          selection: () => roomSelectionRef.current,
          select: (ids) => {
            roomSelectionRef.current = ids;
            propsRef.current.room?.onSelect(ids);
            scheduleRef.current();
          },
          settings: () => ({
            active: propsRef.current.room?.active ?? false,
            tool: propsRef.current.room?.tool ?? 'select',
            gridM: propsRef.current.plan.gridM,
            snap: propsRef.current.plan.snap,
            panTool: propsRef.current.tool === 'pan',
          }),
          view: () => (controllerRef.current as PlanController).view,
          fixtures: {
            selection: () => selectionRef.current,
            select: (ids) => {
              selectionRef.current = ids;
              propsRef.current.onSelect(ids);
              scheduleRef.current();
            },
            inRect: (rect) => (controllerRef.current as PlanController).fixturesInRect(rect),
          },
          icons: {
            selection: () => iconSelectionRef.current,
            select: (ids) => iconEditor.select(ids),
            inRect: (rect) => iconEditor.inRect(rect),
          },
          changed: () => scheduleRef.current(),
          commands: {
            create: (inputs) => propsRef.current.room!.commands.create(inputs),
            move: (moves) => propsRef.current.room!.commands.move(moves),
            update: (updates) => propsRef.current.room!.commands.update(updates),
            remove: (ids) => propsRef.current.room!.commands.remove(ids),
          },
          placed: (created, keep) => propsRef.current.room?.onPlaced(created, keep),
          leaveTool: () => propsRef.current.room?.onLeaveTool(),
          error: (error) => propsRef.current.room?.onError(error),
          baseName: (type) => propsRef.current.room?.baseName(type) ?? '',
          notify: (event) => propsRef.current.room?.onNotify?.(event),
        }),
      [iconEditor],
    );
    useEffect(() => () => roomEditor.dispose(), [roomEditor]);

    const controller = useMemo(
      () =>
        new PlanController({
          room: () => roomEditor,
          icons: () => iconEditor,
          items: () => itemsRef.current,
          selection: () => selectionRef.current,
          select: (ids) => {
            selectionRef.current = ids;
            propsRef.current.onSelect(ids);
            scheduleRef.current();
          },
          settings: () => ({
            gridM: propsRef.current.plan.gridM,
            snap: propsRef.current.plan.snap,
            canEdit: propsRef.current.canEdit,
            tool: propsRef.current.tool,
          }),
          sender,
          changed: () => scheduleRef.current(),
          blocked: () => propsRef.current.onBlocked?.(),
          calibrating: () => propsRef.current.calibration !== null,
          pick: (point) => {
            propsRef.current.calibration?.onPick(point);
            return true;
          },
        }),
      [sender, roomEditor, iconEditor],
    );
    controllerRef.current = controller;
    useEffect(() => () => controller.dispose(), [controller]);

    const fit = () => {
      const { plan, fixtures, room, icons } = propsRef.current;
      const rect = contentBounds(
        plan,
        [...fixtures.map((f) => f.position), ...(icons?.items ?? [])],
        room?.objects ?? [],
      );
      controller.setView(fitView(rect, controller.size));
    };

    useImperativeHandle(ref, () => ({
      fit,
      zoomBy: (factor) => controller.zoomBy(factor),
      commitPositions: (points) => controller.commitPositions(points),
      clientToWorld: (clientX, clientY) => {
        const rect = canvasRef.current?.getBoundingClientRect();
        if (!rect) return null;
        if (
          clientX < rect.left ||
          clientX > rect.right ||
          clientY < rect.top ||
          clientY > rect.bottom
        ) {
          return null;
        }
        return controller.toWorld({ x: clientX - rect.left, y: clientY - rect.top });
      },
      center: () =>
        controller.toWorld({ x: controller.size.width / 2, y: controller.size.height / 2 }),
      snapped: (point, bypass) => controller.snapped(point, bypass),
      room: roomEditor,
      icons: iconEditor,
    }));

    // Drawing ------------------------------------------------------------------------------
    drawRef.current = () => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) return;
      const current = propsRef.current;
      const dpr = window.devicePixelRatio || 1;
      const { width, height } = controller.size;
      const pixelW = Math.max(1, Math.round(width * dpr));
      const pixelH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const looks = current.looks ?? null;
      const selected = new Set(selectionRef.current);
      const byId = new Map<string, Fixture>(current.fixtures.map((f) => [f.id, f]));
      const base: RenderFixture[] = [];
      const top: RenderFixture[] = [];
      for (const item of controller.effectiveItems()) {
        const fixture = byId.get(item.id);
        if (!fixture) continue;
        const render: RenderFixture = {
          id: item.id,
          x: item.x,
          y: item.y,
          yaw: item.yaw,
          glyph: item.glyph,
          label: '',
          selected: selected.has(item.id),
        };
        const look = looks?.get(item.id);
        // Labels show always, or (SPEC §10.2 2D Plan) only on a hovered or selected fixture.
        const { plan } = current;
        if (plan.labelVisibility !== 'focus' || render.selected || controller.hover === item.id) {
          render.label = labelFor(
            fixture,
            plan.labels,
            plan.labelIntensity ? (look?.intensity ?? null) : null,
          );
        }
        if (current.liveHeld?.has(item.id)) render.liveHeld = true;
        if (look) {
          render.look = look;
          if (item.glyph.kind === 'moving') {
            render.beam = beamOf(look, item.yaw, rangesRef.current.get(item.id) ?? DEFAULT_RANGES);
          }
        }
        (render.selected ? top : base).push(render);
      }
      // Group icons: in Edit layout the picked ones are selected; otherwise a group whose
      // fixtures are all selected is. Hovered and selected ones outline their fixtures.
      let iconScene: IconsScene | undefined;
      if (current.icons) {
        const picked = new Set(iconSelectionRef.current);
        const edit = current.canEdit;
        const items: RenderIcon[] = iconEditor.effectiveItems().map((item) => {
          const inLayout = edit && picked.has(item.id);
          const active =
            !edit && item.fixtureIds.length > 0 && item.fixtureIds.every((id) => selected.has(id));
          return {
            ...item,
            selected: inLayout || active,
            hovered: iconEditor.hover === item.id,
            pickedInLayout: inLayout,
          };
        });
        iconScene = {
          items,
          outlines: items
            .filter((i) => i.selected || i.hovered)
            .flatMap((i) =>
              i.fixtureIds.map((fixtureId) => ({
                fixtureId,
                color: i.color ?? themeRef.current.accent,
              })),
            ),
        };
      }
      // The view, for tests and diagnostics: screen x, screen y of the origin, pixels per meter.
      const shown = canvasRef.current;
      if (shown) {
        const { x, y, scale } = controller.view;
        shown.dataset['view'] = `${x.toFixed(2)},${y.toFixed(2)},${scale.toFixed(4)}`;
      }
      drawPlan(ctx, {
        width,
        height,
        view: controller.view,
        plan: current.plan,
        fixtures: [...base, ...top],
        ...(iconScene ? { icons: iconScene } : {}),
        backgroundImage: imageRef.current,
        lasso: controller.lasso ?? roomEditor.lasso,
        ...(current.room
          ? {
              room: {
                objects: roomEditor.effectiveObjects(),
                selected: new Set(roomSelectionRef.current),
                active: current.room.active,
                hover: current.room.active ? roomEditor.hover : null,
                draft: roomEditor.draft,
                pending: roomEditor.pending,
                pointer: roomEditor.pointer,
              },
            }
          : {}),
        calibration: current.calibration?.points ?? [],
        theme: themeRef.current,
        labels: true,
        rotationHandle: current.canEdit,
        captions: { meters: (value) => t('plan.meters', { value }) },
      });
      const mode = controller.mode;
      // The view as text ("x,y,scale" in pixels), so a test can see the plan pan and zoom.
      const view = controller.view;
      canvas.dataset['view'] = [view.x, view.y, view.scale].map((n) => Math.round(n)).join(',');
      const roomCursor = roomEditor.cursor();
      canvas.style.cursor = current.calibration
        ? 'crosshair'
        : roomCursor
          ? roomCursor
          : mode === 'pan'
            ? 'grabbing'
            : mode === 'idle' && spaceRef.current
              ? 'grab'
              : mode === 'drag'
                ? 'move'
                : iconEditor.hover
                  ? current.canEdit
                    ? 'move'
                    : 'pointer'
                  : controller.hover
                    ? 'pointer'
                    : current.tool === 'box'
                      ? 'crosshair'
                      : 'grab';
    };

    // Redraw when the live or previewed look of the fixtures changes (no React render involved).
    useEffect(() => {
      const looks = props.looks;
      if (!looks) return;
      scheduleRef.current();
      return looks.subscribe(() => scheduleRef.current());
    }, [props.looks]);

    // Redraw and reconcile whenever the data or the settings change.
    useEffect(() => {
      controller.reconcile();
      roomEditor.reconcile();
      iconEditor.reconcile();
      scheduleRef.current();
    });

    // Size, theme and the first fit.
    useEffect(() => {
      const wrap = wrapRef.current;
      if (!wrap) return;
      const measure = () => {
        const rect = wrap.getBoundingClientRect();
        const width = Math.max(1, Math.round(rect.width));
        const height = Math.max(1, Math.round(rect.height));
        const first = controller.size.width !== width || controller.size.height !== height;
        controller.setSize(width, height);
        const refit = !fittedRef.current || !controller.viewAdjusted;
        if (refit && rect.width > 0 && rect.height > 0) {
          fittedRef.current = true;
          fit();
        } else if (first) scheduleRef.current();
      };
      measure();
      const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
      observer?.observe(wrap);
      const doc = wrap.ownerDocument;
      const refreshTheme = () => {
        themeRef.current = readTheme(wrap);
        scheduleRef.current();
      };
      refreshTheme();
      const mutations =
        typeof MutationObserver === 'undefined' ? null : new MutationObserver(refreshTheme);
      mutations?.observe(doc.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
      return () => {
        observer?.disconnect();
        mutations?.disconnect();
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      };
    }, [controller]);

    // The background image.
    useEffect(() => {
      if (!props.backgroundUrl) {
        setImage(null);
        return;
      }
      const next = new Image();
      let cancelled = false;
      next.onload = () => {
        if (!cancelled) setImage(next);
      };
      next.onerror = () => {
        if (!cancelled) setImage(null);
      };
      next.src = props.backgroundUrl;
      return () => {
        cancelled = true;
      };
    }, [props.backgroundUrl]);

    // A wheel handler must be non-passive to stop the page from scrolling.
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const onWheel = (event: WheelEvent) => {
        event.preventDefault();
        const rect = canvas.getBoundingClientRect();
        controller.wheel(
          { x: event.clientX - rect.left, y: event.clientY - rect.top },
          event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY,
          event.ctrlKey,
        );
      };
      canvas.addEventListener('wheel', onWheel, { passive: false });
      return () => canvas.removeEventListener('wheel', onWheel);
    }, [controller]);

    const local = (event: ReactPointerEvent): Vec2 => {
      const rect = canvasRef.current?.getBoundingClientRect();
      return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
    };

    const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
      wrapRef.current?.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const p = local(event);
      controller.pointerDown({
        id: event.pointerId,
        x: p.x,
        y: p.y,
        button: event.button,
        pointerType: event.pointerType,
        shift: event.shiftKey,
        ctrl: event.ctrlKey || event.metaKey,
        alt: event.altKey,
        space: spaceRef.current,
      });
    };
    const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const p = local(event);
      controller.pointerMove({
        id: event.pointerId,
        x: p.x,
        y: p.y,
        alt: event.altKey,
        shift: event.shiftKey,
        pointerType: event.pointerType,
      });
    };
    const onPointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      const p = local(event);
      void controller.pointerUp({
        id: event.pointerId,
        x: p.x,
        y: p.y,
        shift: event.shiftKey,
        ctrl: event.ctrlKey || event.metaKey,
        alt: event.altKey,
      });
    };
    const setSpace = (held: boolean) => {
      if (spaceRef.current === held) return;
      spaceRef.current = held;
      scheduleRef.current();
    };
    const onKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === ' ') setSpace(false);
    };
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === ' ') {
        // Space + drag pans: keep the page from scrolling and the Space shortcut (GO) out of it.
        event.preventDefault();
        setSpace(true);
        return;
      }
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        // The menu of the selected fixtures, beside the first one the plan shows.
        const rect = canvasRef.current?.getBoundingClientRect();
        const first = selectionRef.current
          .map((id) => controller.screenOf(id))
          .find((point) => point !== null);
        if (rect && first && propsRef.current.onFixtureMenu) {
          event.preventDefault();
          propsRef.current.onFixtureMenu({
            x: rect.left + first.x + 12,
            y: rect.top + first.y + 12,
            id: null,
          });
        }
        return;
      }
      const used = controller.key({
        key: event.key,
        shift: event.shiftKey,
        ctrl: event.ctrlKey || event.metaKey,
      });
      if (used) {
        event.preventDefault();
        // When Edit layout used Ctrl+C / V / D for room objects, the fixture and cue copy
        // shortcuts (app-wide) must not run as well. With no room object selected the key is
        // not used here and falls through to them.
        if ((event.ctrlKey || event.metaKey) && 'cvd'.includes(event.key.toLowerCase())) {
          event.stopPropagation();
          event.nativeEvent.stopImmediatePropagation();
        }
      }
    };

    return (
      <div
        ref={wrapRef}
        className={styles.wrap}
        tabIndex={0}
        role="application"
        aria-label={props.label}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onBlur={() => setSpace(false)}
        data-testid="plan-canvas-wrap"
        data-mode={props.mode ?? 'live'}
      >
        <canvas
          ref={canvasRef}
          className={styles.canvas}
          data-testid="plan-canvas"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={(event) => controller.pointerCancel(event.pointerId)}
          onPointerLeave={() => {
            roomEditor.leave();
            iconEditor.leave();
          }}
          onContextMenu={(event) => {
            event.preventDefault();
            if (controller.panned) return;
            const rect = canvasRef.current?.getBoundingClientRect();
            const p = { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
            // Fixtures are drawn over room objects, so a fixture under the pointer wins.
            const fixture = controller.fixtureAt(p);
            if (fixture !== null) {
              propsRef.current.onFixtureMenu?.({ x: event.clientX, y: event.clientY, id: fixture });
              return;
            }
            // Group icons are drawn over room objects, so an icon under the pointer wins.
            const icon = controller.iconAt(p);
            if (icon !== null && propsRef.current.icons) {
              propsRef.current.icons.onContextMenu({
                x: event.clientX,
                y: event.clientY,
                id: icon,
              });
              return;
            }
            const room = propsRef.current.room;
            if (!room?.active) return;
            const hit = roomEditor.objectAt(p, false);
            room.onContextMenu({ x: event.clientX, y: event.clientY, id: hit });
          }}
        />
      </div>
    );
  },
);
