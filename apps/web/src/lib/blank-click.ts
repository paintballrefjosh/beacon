import { useMemo, useRef } from 'react';
import type { MouseEvent, PointerEvent } from 'react';

/**
 * "Click on blank space" for a panel: a click whose target is a container that carries
 * `data-blank` (the panel itself, the gaps of a grid, the empty part of a scroll area), as
 * opposed to a control, a header, a row or a cell. Used by the Patch panel to clear the fixture
 * selection. Pure helpers plus one hook, so the rules are tested without a panel.
 */

/** How far the pointer may travel between press and release and still count as a click. */
export const BLANK_CLICK_SLOP_PX = 5;

/** The attribute that marks a container whose own (not its children's) area is blank. */
export const BLANK_ATTRIBUTE = 'data-blank';

interface PointLike {
  target: EventTarget | null;
  clientX: number;
  clientY: number;
}

/**
 * Is this point on blank space? The target must be a marked container itself, and not on its
 * scrollbar (a scrollbar belongs to the element, so the target is the scroller there too).
 */
export function isBlankPoint(event: PointLike): boolean {
  const target = event.target;
  if (!(target instanceof Element) || !target.hasAttribute(BLANK_ATTRIBUTE)) return false;
  // jsdom and hidden elements have no size: nothing to measure, so treat them as blank.
  if (target instanceof HTMLElement && target.clientWidth > 0 && target.clientHeight > 0) {
    const box = target.getBoundingClientRect();
    const x = event.clientX - box.left - target.clientLeft;
    const y = event.clientY - box.top - target.clientTop;
    if (x < 0 || y < 0 || x >= target.clientWidth || y >= target.clientHeight) return false;
  }
  return true;
}

interface Press {
  x: number;
  y: number;
  blank: boolean;
}

/**
 * Handlers for the element that wraps the blank areas. `onBlank` runs for a plain click (no
 * Ctrl, Meta, Alt or Shift) that began and ended on blank space without the pointer travelling:
 * the end of a drag or a text selection does not count.
 */
export function useBlankClick(onBlank: () => void) {
  const press = useRef<Press | null>(null);
  const callback = useRef(onBlank);
  callback.current = onBlank;
  return useMemo(
    () => ({
      onPointerDown: (event: PointerEvent<HTMLElement>) => {
        press.current = { x: event.clientX, y: event.clientY, blank: isBlankPoint(event) };
      },
      onClick: (event: MouseEvent<HTMLElement>) => {
        const start = press.current;
        press.current = null;
        if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        if (!isBlankPoint(event)) return;
        if (start) {
          if (!start.blank) return;
          if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > BLANK_CLICK_SLOP_PX) {
            return;
          }
        }
        callback.current();
      },
    }),
    [],
  );
}
