import { evaluatePreview, linearCss, sampleChase, sampleCurve, sampleShape } from './fx-model.js';
import type { PreviewModel } from './fx-model.js';

/** Colors the preview is drawn with (read from the theme's CSS variables). */
export interface PreviewPalette {
  background: string;
  grid: string;
  curve: string;
  dot: string;
  dotOutline: string;
  text: string;
}

export const FALLBACK_PALETTE: PreviewPalette = {
  background: '#0b0e11',
  grid: '#2b3540',
  curve: '#ffb84d',
  dot: '#ffffff',
  dotOutline: '#0b0e11',
  text: '#9fadba',
};

/** Fixtures up to this many get their number next to the dot. */
const LABEL_LIMIT = 12;

/**
 * Draw one frame of the effect preview. `cycles` is the effect's elapsed cycles (the same
 * number `effectCycles` gives the evaluator); one dot per fixture sits on the curve at its baked
 * phase and moves with it. A waveform shows its curve, a position shape the pan/tilt path, a
 * chase its color strip with the fixtures' current colors. Fixtures that wait for their turn
 * (Overlap) are dimmed. Pure drawing: no state, no DOM.
 */
export function drawPreview(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  model: PreviewModel,
  cycles: number,
  palette: PreviewPalette,
): void {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.background;
  ctx.fillRect(0, 0, width, height);
  const dots = evaluatePreview(model, cycles);
  if (model.kind === 'position-shape') drawShape(ctx, width, height, model, dots, palette);
  else if (model.kind === 'color-chase') drawChase(ctx, width, height, model, dots, palette);
  else drawWave(ctx, width, height, model, dots, palette);
}

function dot(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  fill: string,
  palette: PreviewPalette,
  label: string | null,
): void {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = palette.dotOutline;
  ctx.stroke();
  if (label) {
    ctx.fillStyle = palette.text;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(label, x + r + 3, y - r);
  }
}

function drawWave(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  model: PreviewModel,
  dots: ReturnType<typeof evaluatePreview>,
  palette: PreviewPalette,
): void {
  const pad = 16;
  const w = width - pad * 2;
  const h = height - pad * 2;
  const px = (x: number) => pad + x * w;
  const py = (v: number) => pad + (1 - v) * h;
  ctx.lineWidth = 1;
  ctx.strokeStyle = palette.grid;
  for (const v of [0, 0.5, 1]) {
    ctx.beginPath();
    ctx.moveTo(pad, py(v));
    ctx.lineTo(pad + w, py(v));
    ctx.stroke();
  }
  const curve = sampleCurve(model);
  ctx.beginPath();
  curve.forEach((v, k) => {
    const x = px(k / (curve.length - 1));
    if (k === 0) ctx.moveTo(x, py(v));
    else ctx.lineTo(x, py(v));
  });
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = palette.curve;
  ctx.stroke();
  for (const d of dots) {
    dot(
      ctx,
      px(d.x),
      py(d.value),
      6,
      d.waiting ? palette.grid : palette.dot,
      palette,
      dots.length <= LABEL_LIMIT && !d.waiting ? String(d.index + 1) : null,
    );
  }
}

function drawShape(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  model: PreviewModel,
  dots: ReturnType<typeof evaluatePreview>,
  palette: PreviewPalette,
): void {
  const side = Math.min(width, height) - 32;
  const left = (width - side) / 2;
  const top = (height - side) / 2;
  const px = (pan: number) => left + pan * side;
  const py = (tilt: number) => top + (1 - tilt) * side;
  ctx.lineWidth = 1;
  ctx.strokeStyle = palette.grid;
  ctx.strokeRect(left, top, side, side);
  ctx.beginPath();
  ctx.moveTo(px(0.5), top);
  ctx.lineTo(px(0.5), top + side);
  ctx.moveTo(left, py(0.5));
  ctx.lineTo(left + side, py(0.5));
  ctx.stroke();
  const path = sampleShape(model);
  ctx.beginPath();
  path.forEach((p, k) => {
    if (k === 0) ctx.moveTo(px(p.pan), py(p.tilt));
    else ctx.lineTo(px(p.pan), py(p.tilt));
  });
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = palette.curve;
  ctx.stroke();
  for (const d of dots) {
    dot(
      ctx,
      px(d.value),
      py(d.tilt ?? 0.5),
      6,
      d.waiting ? palette.grid : palette.dot,
      palette,
      dots.length <= LABEL_LIMIT && !d.waiting ? String(d.index + 1) : null,
    );
  }
}

function drawChase(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  model: PreviewModel,
  dots: ReturnType<typeof evaluatePreview>,
  palette: PreviewPalette,
): void {
  const pad = 16;
  const w = width - pad * 2;
  const stripH = 34;
  const strip = sampleChase(model);
  const barW = w / strip.length;
  strip.forEach((rgb, k) => {
    ctx.fillStyle = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
    ctx.fillRect(pad + k * barW, pad, Math.ceil(barW) + 0.5, stripH);
  });
  ctx.lineWidth = 1;
  ctx.strokeStyle = palette.grid;
  ctx.strokeRect(pad, pad, w, stripH);
  // Each fixture's marker on the strip at its phase.
  for (const d of dots) {
    if (d.waiting) continue;
    const x = pad + d.x * w;
    ctx.beginPath();
    ctx.moveTo(x, pad + stripH + 2);
    ctx.lineTo(x - 5, pad + stripH + 11);
    ctx.lineTo(x + 5, pad + stripH + 11);
    ctx.closePath();
    ctx.fillStyle = palette.dot;
    ctx.fill();
  }
  // And the color every fixture shows right now.
  const lampsTop = pad + stripH + 26;
  const count = Math.max(1, dots.length);
  const r = Math.max(5, Math.min(18, (w / count - 6) / 2));
  const step = w / count;
  for (const d of dots) {
    dot(
      ctx,
      pad + step * (d.index + 0.5),
      lampsTop + r,
      r,
      linearCss(d.rgb ?? [0, 0, 0]),
      palette,
      null,
    );
  }
}
