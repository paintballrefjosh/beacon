import { useCallback, useEffect, useRef } from 'react';
import type { MouseEvent, PointerEvent } from 'react';

/** How long a finger has to rest on a tile before its menu opens (the usual touch value). */
export const LONG_PRESS_MS = 500;
/** How far the finger may drift (px) before it counts as a scroll or drag, not a press. */
const SLOP = 10;

/**
 * Long-press on touch (and pen) as a right-click. Spread the result on the element, next to its
 * own `onContextMenu`: `onLongPress` gets the pointer's position, as `onContextMenu` would. The
 * click that follows the lift is swallowed, so a long press never also activates the tile. Mouse
 * input is ignored (it has a right button); browsers that send `contextmenu` on a long press
 * (Android) are served by the element's own handler.
 */
export function useLongPress(onLongPress: (x: number, y: number) => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef({ x: 0, y: 0 });
  const fired = useRef(false);
  const latest = useRef(onLongPress);
  latest.current = onLongPress;

  const cancel = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback(
    (event: PointerEvent) => {
      fired.current = false;
      if (event.pointerType === 'mouse' || !event.isPrimary) return;
      start.current = { x: event.clientX, y: event.clientY };
      cancel();
      timer.current = setTimeout(() => {
        timer.current = null;
        fired.current = true;
        latest.current(start.current.x, start.current.y);
      }, LONG_PRESS_MS);
    },
    [cancel],
  );
  const onPointerMove = useCallback(
    (event: PointerEvent) => {
      if (timer.current === null) return;
      if (Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > SLOP) {
        cancel();
      }
    },
    [cancel],
  );
  const onClickCapture = useCallback((event: MouseEvent) => {
    if (!fired.current) return;
    fired.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onClickCapture,
  };
}
