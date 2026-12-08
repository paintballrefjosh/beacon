import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { toZoomed } from '../state/ui-zoom.js';
import styles from './help-tip.module.css';

const GAP = 6;
const MARGIN = 8;
const CLOSE_DELAY_MS = 120;

/**
 * A label that explains itself: the text shows in a popup on hover, on keyboard focus and when
 * the label is clicked or tapped (a click pins it open until the next click, Escape or a click
 * elsewhere), so it also works on touch screens where there is no hover. The popup is linked to
 * the label with `aria-describedby` and is not clipped by scrolling panels.
 */
export function HelpTip(props: { children: ReactNode; text: string; className?: string }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const pointer = useRef(false);
  const leaveTimer = useRef<number | undefined>(undefined);
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const open = hover || focused || pinned;

  const closeAll = () => {
    window.clearTimeout(leaveTimer.current);
    setHover(false);
    setFocused(false);
    setPinned(false);
  };

  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  // Put the popup under the label (above it when there is no room), inside the window.
  useLayoutEffect(() => {
    if (!open) {
      setPlace(null);
      return;
    }
    const anchor = trigger.current?.getBoundingClientRect();
    const box = popup.current?.getBoundingClientRect();
    if (!anchor || !box) return;
    const left = Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - box.width - MARGIN));
    const below = anchor.bottom + GAP;
    const top =
      below + box.height > window.innerHeight - MARGIN && anchor.top - GAP - box.height >= MARGIN
        ? anchor.top - GAP - box.height
        : below;
    setPlace({ left: toZoomed(left), top: toZoomed(top) });
  }, [open, props.text]);

  // A tap or click anywhere else, and Escape, close it.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (trigger.current?.contains(target) || popup.current?.contains(target)) return;
      closeAll();
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') closeAll();
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);

  const enter = () => {
    window.clearTimeout(leaveTimer.current);
    setHover(true);
  };
  const leave = () => {
    window.clearTimeout(leaveTimer.current);
    leaveTimer.current = window.setTimeout(() => setHover(false), CLOSE_DELAY_MS);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      closeAll();
    }
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`${styles.trigger} ${props.className ?? ''}`}
        aria-describedby={open ? id : undefined}
        data-open={open ? 'true' : undefined}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onPointerDown={() => {
          pointer.current = true;
        }}
        onFocus={() => {
          // A click also focuses the button; only focus that came from the keyboard opens it.
          if (!pointer.current) setFocused(true);
          pointer.current = false;
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
        onClick={(event) => {
          event.stopPropagation();
          if (pinned || (focused && !hover)) closeAll();
          else setPinned(true);
        }}
      >
        {props.children}
      </button>
      {open
        ? createPortal(
            <div
              ref={popup}
              id={id}
              role="tooltip"
              className={styles.popup}
              style={place ?? { left: 0, top: 0, visibility: 'hidden' }}
              onMouseEnter={enter}
              onMouseLeave={leave}
            >
              {props.text}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
