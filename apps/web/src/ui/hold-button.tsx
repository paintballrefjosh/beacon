import { useCallback, useEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, KeyboardEvent, PointerEvent, ReactNode } from 'react';
import styles from './hold-button.module.css';

export interface HoldButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'onClick' | 'onPointerDown' | 'onPointerUp' | 'onKeyDown' | 'onKeyUp' | 'children'
> {
  /** How long the press must be held before `onHold` fires (default 1000 ms). */
  holdMs?: number;
  /** Fires once when the hold completes. */
  onHold: () => void;
  /** Fires when the button is released early (a tap): show a "hold to ..." hint. */
  onEarlyRelease?: () => void;
  children: ReactNode;
}

/**
 * A button that only acts when it is pressed and held (default 1 s), so a stray tap on a
 * touch screen can never trigger a drastic action. A fill shows the progress; letting go
 * early cancels. Works with a finger, a mouse and the keyboard (hold Space or Enter).
 */
export function HoldButton(props: HoldButtonProps) {
  const {
    holdMs = 1000,
    onHold,
    onEarlyRelease,
    children,
    className,
    disabled,
    style,
    ...rest
  } = props;
  const [holding, setHolding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onHoldRef = useRef(onHold);
  onHoldRef.current = onHold;

  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    setHolding(false);
  }, []);

  const start = useCallback(() => {
    if (timer.current !== undefined) return;
    setHolding(true);
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setHolding(false);
      onHoldRef.current();
    }, holdMs);
  }, [holdMs]);

  const release = useCallback(() => {
    const wasHolding = timer.current !== undefined;
    cancel();
    if (wasHolding) onEarlyRelease?.();
  }, [cancel, onEarlyRelease]);

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (disabled) cancel();
  }, [disabled, cancel]);

  const onPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (disabled || event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    start();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled || event.repeat) return;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      start();
    }
  };
  const onKeyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      release();
    }
  };

  return (
    <button
      type="button"
      {...rest}
      disabled={disabled}
      className={`${styles.hold} ${holding ? styles.holding : ''} ${className ?? ''}`}
      style={{ ...style, ['--hold-ms' as string]: `${holdMs}ms` }}
      data-holding={holding ? 'true' : undefined}
      onPointerDown={onPointerDown}
      onPointerUp={release}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={cancel}
      onContextMenu={(event) => event.preventDefault()}
    >
      <span className={styles.fill} aria-hidden="true" />
      <span className={styles.label}>{children}</span>
    </button>
  );
}
