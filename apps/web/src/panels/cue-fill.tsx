import type { CSSProperties } from 'react';
import styles from './cue-fill.module.css';

/** How far a cue is through a transition: a GO fading in, or a release fading out. */
export interface CueFillState {
  kind: 'in' | 'out';
  /** 0..1 as the playback event reports it (1 = the transition is done). */
  progress: number;
}

/** What the fill covers, 0..1: it fills up for a GO and drains for a release. */
export function fillAmount(fill: CueFillState): number {
  const progress = Math.min(1, Math.max(0, fill.progress));
  return fill.kind === 'in' ? progress : 1 - progress;
}

/**
 * The coloured background of a cue's row or card, scaled from the left edge to show the
 * transition. Playback reports progress about ten times a second; the CSS transition fills the
 * gaps so the bar moves smoothly. The parent must be `position: relative`.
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
      style={{ '--fill': amount } as CSSProperties}
    />
  );
}
