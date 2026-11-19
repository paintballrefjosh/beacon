import { effectCycles } from '@beacon/core';
import { useEffect, useRef } from 'react';
import { browserFrameClock } from '../../lib/frame-clock.js';
import type { FrameClock } from '../../lib/frame-clock.js';
import { FALLBACK_PALETTE, drawPreview } from '../../lib/fx-preview-draw.js';
import type { PreviewPalette } from '../../lib/fx-preview-draw.js';
import type { PreviewModel } from '../../lib/fx-model.js';
import { FALLBACK_BPM } from '../../lib/plan/fx-preview.js';
import type { BeatSource } from '../../lib/plan/fx-preview.js';
import styles from '../effects.module.css';

const WIDTH = 720;
const HEIGHT = 200;

function readPalette(node: HTMLElement): PreviewPalette {
  const css = getComputedStyle(node);
  const get = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    background: get('--bg-sunken', FALLBACK_PALETTE.background),
    grid: get('--border-strong', FALLBACK_PALETTE.grid),
    curve: get('--accent', FALLBACK_PALETTE.curve),
    dot: get('--text', FALLBACK_PALETTE.dot),
    dotOutline: get('--bg-sunken', FALLBACK_PALETTE.dotOutline),
    text: get('--text-muted', FALLBACK_PALETTE.text),
  };
}

export interface FxPreviewProps {
  model: PreviewModel;
  /** The tempo clock tempo-locked effects run on. */
  beat: BeatSource;
  /** Frame source; tests pass a manual clock. */
  clock?: FrameClock;
  paused: boolean;
  label: string;
}

/**
 * The live preview of an effect: its curve (or pan/tilt path, or colour strip) with one dot per
 * fixture at its baked phase, moving with the effect. Tempo-locked effects follow the tempo
 * clock, so the preview is on the beat of the output; Hz effects run on wall time. It animates
 * on its own animation frames and never re-renders React: the wrapper's data attributes
 * (`data-cycles`, `data-phases`) are what tests and tooling read.
 */
export function FxPreview({
  model,
  beat,
  clock = browserFrameClock,
  paused,
  label,
}: FxPreviewProps) {
  const wrapper = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const modelRef = useRef(model);
  modelRef.current = model;
  const started = useRef<number | null>(null);
  /** The elapsed seconds when paused, so resuming continues from the same picture. */
  const frozen = useRef(0);

  useEffect(() => {
    const node = canvas.current;
    const box = wrapper.current;
    if (!node || !box) return;
    const ctx = node.getContext('2d');
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    node.width = WIDTH * dpr;
    node.height = HEIGHT * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    let palette = readPalette(box);
    let paletteAt = clock.now();
    let handle: number | null = null;
    started.current ??= clock.now();

    const frame = (now: number) => {
      const current = modelRef.current;
      const timeSec = paused ? frozen.current : (now - (started.current ?? now)) / 1000;
      if (!paused) frozen.current = timeSec;
      const beats = beat.ready ? beat.beats(now) : (timeSec * FALLBACK_BPM) / 60;
      const cycles = effectCycles(current.fx, timeSec, beats);
      if (now - paletteAt > 1000) {
        palette = readPalette(box);
        paletteAt = now;
      }
      drawPreview(ctx, WIDTH, HEIGHT, current, cycles, palette);
      box.setAttribute('data-cycles', (Math.round(cycles * 1000) / 1000).toString());
    };
    const loop = (now: number) => {
      frame(now);
      handle = clock.request(loop);
    };
    frame(clock.now());
    if (!paused) handle = clock.request(loop);
    return () => {
      if (handle !== null) clock.cancel(handle);
    };
    // The model is read through a ref on every frame; a new model is drawn by the next frame
    // (or, when paused, by the effect below).
  }, [beat, clock, paused]);

  // A changed model while paused redraws the frozen picture once.
  useEffect(() => {
    if (!paused) return;
    const node = canvas.current;
    const box = wrapper.current;
    const ctx = node?.getContext('2d');
    if (!ctx || !box) return;
    const timeSec = frozen.current;
    const beats = beat.ready ? beat.beats(clock.now()) : (timeSec * FALLBACK_BPM) / 60;
    drawPreview(
      ctx,
      WIDTH,
      HEIGHT,
      model,
      effectCycles(model.fx, timeSec, beats),
      readPalette(box),
    );
  }, [model, paused, beat, clock]);

  return (
    <div
      ref={wrapper}
      className={styles.previewBox}
      data-testid="fx-preview"
      data-kind={model.kind}
      data-dots={model.dots}
      data-playing={paused ? 'false' : 'true'}
      data-phases={model.phases.map((p) => Math.round(p * 1000) / 1000).join(',')}
    >
      <canvas ref={canvas} className={styles.canvas} role="img" aria-label={label} />
    </div>
  );
}
