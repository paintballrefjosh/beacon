import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { createWheelAccumulator, nudged } from '../lib/nudge.js';
import styles from './fader.module.css';

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

export interface FaderProps {
  /** 0..1 */
  value: number;
  onChange: (value: number) => void;
  /** Called once when a drag or key press ends (e.g. to flush a throttled send). */
  onCommit?: (value: number) => void;
  /** Accessible name. */
  label: string;
  orientation?: 'horizontal' | 'vertical';
  disabled?: boolean;
  /** One nudge by arrow key or mouse wheel (default 0.01 = 1 %); Shift is a tenth, Ctrl ten times. */
  step?: number;
  /** Nudge with the mouse wheel while the fader has focus (default true). */
  wheel?: boolean;
  /** Text for assistive tech and the optional readout (default "NN%"). */
  valueText?: string;
  /** Marks a value the programmer holds ("active" highlighting). */
  active?: boolean;
  /** A bigger track and thumb for the main fader of a panel. */
  big?: boolean;
  className?: string;
  /** The levels a limit allows (0..1): the rest of the track is shaded. */
  allowed?: { min: number; max: number } | undefined;
}

/** After the last wheel tick this long, the burst is over and `onCommit` is called. */
const WHEEL_COMMIT_MS = 150;

/**
 * A touch-friendly fader (`role="slider"`): drag it, or nudge it with the arrow keys (one step
 * each, Shift for fine steps of a tenth, Ctrl for coarse steps of ten), Page Up/Down (10 %),
 * Home and End. While it has focus (click it or Tab to it) the mouse wheel nudges it the same
 * way and does not scroll the page; a fader that is only under the pointer leaves the wheel to
 * the page, so scrolling a panel past it never changes a level. It is controlled: the parent owns
 * the value and decides how fast `onChange` reaches the server.
 */
export function Fader(props: FaderProps) {
  const {
    value,
    onChange,
    onCommit,
    label,
    orientation = 'horizontal',
    disabled,
    step = 0.01,
    wheel = true,
    valueText,
    active,
    big,
    className,
    allowed,
  } = props;
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const [focused, setFocused] = useState(false);
  const vertical = orientation === 'vertical';
  const level = clamp01(value);

  const fromPointer = (event: PointerEvent): number | null => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect) return null;
    // The thumb's centre travels between half a thumb from each end (so the whole thumb stays
    // inside the box and can be grabbed at 0 % and 100 %): map the pointer onto that travel.
    const inset = (thumb.current?.offsetWidth ?? 0) / 2;
    const size = (vertical ? rect.height : rect.width) - inset * 2;
    if (size <= 0) return null;
    return clamp01(
      vertical
        ? 1 - (event.clientY - rect.top - inset) / size
        : (event.clientX - rect.left - inset) / size,
    );
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const next = fromPointer(event);
    if (next === null) return;
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    onChange(next);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging.current || disabled) return;
    const next = fromPointer(event);
    if (next !== null) onChange(next);
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const next = fromPointer(event);
    onCommit?.(next ?? level);
  };

  // Nudges can arrive faster than React renders: carry on from the last value we sent.
  const latest = useRef({ level, sent: null as { value: number; at: number } | null });
  latest.current.level = level;
  const base = (): number => {
    const sent = latest.current.sent;
    return sent && Date.now() - sent.at < 250 ? sent.value : latest.current.level;
  };
  const send = (next: number) => {
    latest.current.sent = { value: next, at: Date.now() };
    onChange(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        next = nudged(base(), 1, step, event);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        next = nudged(base(), -1, step, event);
        break;
      case 'PageUp':
        next = nudged(base(), 1, 0.1);
        break;
      case 'PageDown':
        next = nudged(base(), -1, 0.1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    send(next);
    onCommit?.(next);
  };

  // The wheel listener is not passive (a passive one cannot stop the page scrolling or Ctrl+wheel
  // zooming), so it only exists while the fader has focus and the wheel is meant for it.
  const callbacks = useRef({ onChange: send, onCommit, step, base });
  callbacks.current = { onChange: send, onCommit, step, base };
  useEffect(() => {
    const element = track.current;
    if (!focused || !wheel || disabled || !element) return;
    const accumulator = createWheelAccumulator();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: number | null = null;
    const finish = () => {
      timer = undefined;
      if (pending !== null) callbacks.current.onCommit?.(pending);
      pending = null;
    };
    const onWheel = (event: WheelEvent) => {
      // Only a wheel over the focused fader is ours; anything else scrolls as usual.
      if (element.ownerDocument.activeElement !== element) return;
      event.preventDefault();
      const count = accumulator.push(event);
      if (count === 0) return;
      const next = nudged(callbacks.current.base(), count, callbacks.current.step, event);
      pending = next;
      callbacks.current.onChange(next);
      clearTimeout(timer);
      timer = setTimeout(finish, WHEEL_COMMIT_MS);
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      element.removeEventListener('wheel', onWheel);
      clearTimeout(timer);
      finish();
    };
  }, [focused, wheel, disabled]);

  // One decimal, so a fine (0.1 %) nudge shows in the value assistive technology reads.
  const percent = Math.round(level * 1000) / 10;
  const classes = [
    styles.fader,
    vertical ? styles.vertical : styles.horizontal,
    big ? styles.big : '',
    active ? styles.active : '',
    disabled ? styles.disabled : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={track}
      className={classes}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-orientation={orientation}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={valueText ?? `${percent}%`}
      aria-disabled={disabled ? true : undefined}
      data-active={active ? 'true' : undefined}
      style={{ '--level': level } as CSSProperties}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <div className={styles.rail}>
        <div className={styles.fill} />
        {allowed && allowed.min > 0 ? (
          <div
            className={styles.lower}
            data-limit="min"
            style={{ '--edge': allowed.min } as CSSProperties}
          />
        ) : null}
        {allowed && allowed.max < 1 ? (
          <div
            className={styles.upper}
            data-limit="max"
            style={{ '--edge': allowed.max } as CSSProperties}
          />
        ) : null}
      </div>
      <div ref={thumb} className={styles.thumb} />
    </div>
  );
}
