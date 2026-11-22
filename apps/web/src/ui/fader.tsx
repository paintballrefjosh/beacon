import { useRef } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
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
  /** Arrow key step (default 0.01; Shift = 10x). */
  step?: number;
  /** Text for assistive tech and the optional readout (default "NN%"). */
  valueText?: string;
  /** Marks a value the programmer holds ("active" highlighting). */
  active?: boolean;
  /** A bigger track and thumb for the main fader of a panel. */
  big?: boolean;
  className?: string;
}

/**
 * A touch-friendly fader (`role="slider"`): drag it, or use the arrow keys (Shift = bigger
 * steps), Page Up/Down (10 %), Home and End. It is controlled: the parent owns the value and
 * decides how fast `onChange` reaches the server.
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
    valueText,
    active,
    big,
    className,
  } = props;
  const track = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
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

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const big10 = event.shiftKey ? 10 : 1;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        next = level + step * big10;
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        next = level - step * big10;
        break;
      case 'PageUp':
        next = level + 0.1;
        break;
      case 'PageDown':
        next = level - 0.1;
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
    const clamped = clamp01(Math.round(next * 1000) / 1000);
    onChange(clamped);
    onCommit?.(clamped);
  };

  const percent = Math.round(level * 100);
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
    >
      <div className={styles.rail}>
        <div className={styles.fill} />
      </div>
      <div ref={thumb} className={styles.thumb} />
    </div>
  );
}
