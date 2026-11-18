import { useRef } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { hsvToRgb } from '../lib/color-math.js';
import styles from './pad.module.css';

const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

export interface XyPadProps {
  /** 0..1 left to right. */
  x: number;
  /** 0..1 bottom to top. */
  y: number;
  onChange: (value: { x: number; y: number }) => void;
  onCommit?: (value: { x: number; y: number }) => void;
  label: string;
  valueText: string;
  /** Fine mode: moving the pointer changes the value at a tenth of the distance. */
  fine?: boolean;
  /** Both axes hold programmed values (active highlighting). */
  active?: boolean;
  disabled?: boolean;
}

const FINE_RATIO = 0.1;

/**
 * A two-axis pad (pan/tilt). Coarse mode jumps to the pointer; fine mode moves relative to
 * where the drag started, ten times slower, for precise aiming. Arrow keys nudge by 1 %
 * (0.1 % in fine mode, 10 % with Shift).
 */
export function XyPad(props: XyPadProps) {
  const { x, y, onChange, onCommit, label, valueText, fine, active, disabled } = props;
  const surface = useRef<HTMLDivElement>(null);
  const drag = useRef<{ px: number; py: number; x: number; y: number } | null>(null);

  const rectOf = () => {
    const rect = surface.current?.getBoundingClientRect();
    return rect && rect.width > 0 && rect.height > 0 ? rect : null;
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const rect = rectOf();
    const start = drag.current;
    if (!rect || !start) return null;
    if (fine) {
      return {
        x: clamp01(start.x + ((event.clientX - start.px) / rect.width) * FINE_RATIO),
        y: clamp01(start.y - ((event.clientY - start.py) / rect.height) * FINE_RATIO),
      };
    }
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01(1 - (event.clientY - rect.top) / rect.height),
    };
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || !rectOf()) return;
    drag.current = { px: event.clientX, py: event.clientY, x, y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    const next = move(event);
    if (next) onChange(next);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || disabled) return;
    const next = move(event);
    if (next) onChange(next);
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    const next = move(event);
    drag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    onCommit?.(next ?? { x, y });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const unit = (fine ? 0.001 : 0.01) * (event.shiftKey ? 10 : 1);
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-unit, 0],
      ArrowRight: [unit, 0],
      ArrowUp: [0, unit],
      ArrowDown: [0, -unit],
    };
    const d = delta[event.key];
    if (!d) return;
    event.preventDefault();
    const next = { x: clamp01(x + d[0]), y: clamp01(y + d[1]) };
    onChange(next);
    onCommit?.(next);
  };

  return (
    <div
      ref={surface}
      className={`${styles.pad} ${active ? styles.active : ''} ${disabled ? styles.disabled : ''}`}
      role="application"
      aria-roledescription="XY pad"
      aria-label={label}
      aria-valuetext={valueText}
      tabIndex={disabled ? -1 : 0}
      data-active={active ? 'true' : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
    >
      <div className={styles.crossH} />
      <div className={styles.crossV} />
      <div className={styles.dot} style={{ left: `${x * 100}%`, bottom: `${y * 100}%` }} />
    </div>
  );
}

export interface ColorWheelProps {
  /** Degrees 0..360. */
  hue: number;
  /** 0..1 */
  saturation: number;
  onChange: (value: { hue: number; saturation: number }) => void;
  onCommit?: (value: { hue: number; saturation: number }) => void;
  label: string;
  /** The wheel is dimmed by the brightness slider so the picked point reads true. */
  brightness?: number;
  disabled?: boolean;
}

/** A hue (angle) and saturation (radius) wheel. */
export function ColorWheel(props: ColorWheelProps) {
  const { hue, saturation, onChange, onCommit, label, brightness = 1, disabled } = props;
  const surface = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const fromPointer = (event: PointerEvent) => {
    const rect = surface.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    const dx = event.clientX - (rect.left + rect.width / 2);
    const dy = event.clientY - (rect.top + rect.height / 2);
    const radius = rect.width / 2;
    const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    return {
      hue: (angle + 360) % 360,
      saturation: clamp01(Math.hypot(dx, dy) / radius),
    };
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const next = fromPointer(event);
    if (!next) return;
    dragging.current = true;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    onChange(next);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging.current || disabled) return;
    const next = fromPointer(event);
    if (next) onChange(next);
  };
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    onCommit?.(fromPointer(event) ?? { hue, saturation });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = event.shiftKey ? 15 : 3;
    let next: { hue: number; saturation: number } | null = null;
    if (event.key === 'ArrowRight') next = { hue: (hue + step) % 360, saturation };
    else if (event.key === 'ArrowLeft') next = { hue: (hue - step + 360) % 360, saturation };
    else if (event.key === 'ArrowUp') next = { hue, saturation: clamp01(saturation + 0.05) };
    else if (event.key === 'ArrowDown') next = { hue, saturation: clamp01(saturation - 0.05) };
    if (!next) return;
    event.preventDefault();
    onChange(next);
    onCommit?.(next);
  };

  const angle = (hue * Math.PI) / 180;
  const left = 50 + Math.sin(angle) * saturation * 50;
  const top = 50 - Math.cos(angle) * saturation * 50;
  const [r, g, b] = hsvToRgb({ h: hue, s: saturation, v: 1 });

  return (
    <div
      ref={surface}
      className={`${styles.wheel} ${disabled ? styles.disabled : ''}`}
      role="application"
      aria-roledescription="colour wheel"
      aria-label={label}
      aria-valuetext={`hue ${Math.round(hue)}°, saturation ${Math.round(saturation * 100)}%`}
      tabIndex={disabled ? -1 : 0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onKeyDown={onKeyDown}
    >
      <div className={styles.wheelDim} style={{ opacity: 1 - clamp01(brightness) }} />
      <div
        className={styles.wheelDot}
        style={{ left: `${left}%`, top: `${top}%`, background: `rgb(${r}, ${g}, ${b})` }}
      />
    </div>
  );
}
