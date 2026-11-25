import type { CSSProperties } from 'react';
import styles from './cue-fill.module.css';

/**
 * What a cue's background shows (SPEC §10.2):
 *
 * - `in`: the cue a GO is fading in: the fill grows from the left over `progress`;
 * - `done`: a cue that has been reached (the cue a transition ended on, a Back landed on, and
 *   every cue before the running one): solid;
 * - `out`: a cue being released: the fill drains from `from` to nothing over `progress`;
 * - `back`: the cue a Back left: the same green fill recedes from `from` to nothing.
 */
export interface CueFillState {
  kind: 'in' | 'done' | 'out' | 'back';
  /** 0..1 as the playback event reports it (1 = the transition is done). */
  progress: number;
  /** `out` and `back`: how full the fill was when it started to recede (default 1). */
  from?: number;
  /** The transition is paused: the fill holds, with a marked edge. */
  paused?: boolean;
}

/** What the fill covers, 0..1: it fills up for a GO and recedes for a release or a Back. */
export function fillAmount(fill: CueFillState): number {
  const progress = Math.min(1, Math.max(0, fill.progress));
  switch (fill.kind) {
    case 'in':
      return progress;
    case 'done':
      return 1;
    case 'out':
    case 'back':
      return Math.min(1, Math.max(0, fill.from ?? 1)) * (1 - progress);
  }
}

/**
 * The colored background of a cue's row or card, scaled from the left edge to show the
 * transition. Playback reports progress about ten times a second; the CSS transition fills the
 * gaps so the bar moves smoothly (and stands still while the transition is paused). The parent
 * must be `position: relative`.
 */
export function CueFill(props: { fill: CueFillState }) {
  const amount = fillAmount(props.fill);
  return (
    <span
      className={styles.fill}
      role="presentation"
      data-testid="cue-fill"
      data-kind={props.fill.kind}
      data-amount={amount.toFixed(3)}
      data-paused={props.fill.paused ? 'true' : undefined}
      style={{ '--fill': amount } as CSSProperties}
    />
  );
}
