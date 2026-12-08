import { useCallback, useSyncExternalStore } from 'react';

/**
 * The interface zoom (the top bar's − 100 % + control): CSS `zoom` on the main window's
 * `<html>`, so the whole interface (panels, dialogs, menus) scales together. Remembered in this
 * browser. Pop-out windows keep the browser's own zoom (Ctrl + / Ctrl −).
 */
export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

const KEY = 'beacon.uiZoom';
const listeners = new Set<() => void>();
let current: number | null = null;

export function isZoomStep(value: number): boolean {
  return (ZOOM_STEPS as readonly number[]).includes(value);
}

function read(): number {
  try {
    const stored = Number(globalThis.localStorage.getItem(KEY));
    return isZoomStep(stored) ? stored : 1;
  } catch {
    return 1;
  }
}

/** Set the zoom on a document: CSS `zoom` and the `--ui-zoom` variable the styles use. */
export function applyZoom(doc: Document, zoom: number): void {
  const root = doc.documentElement;
  if (zoom === 1) {
    root.style.removeProperty('zoom');
    root.style.removeProperty('--ui-zoom');
  } else {
    root.style.setProperty('zoom', String(zoom));
    root.style.setProperty('--ui-zoom', String(zoom));
  }
}

/** The zoom applied to `doc` (1 when none). */
export function zoomOf(doc: Document = document): number {
  const value = Number(doc.documentElement.style.getPropertyValue('zoom'));
  return Number.isFinite(value) && value > 0 ? value : 1;
}

/**
 * Screen coordinates (`clientX`, `getBoundingClientRect`, `innerWidth`) are in on-screen pixels;
 * `left`/`top` of an element under the zoom are multiplied by it. This turns the former into the
 * latter, for popups placed by hand.
 */
export function toZoomed(px: number, doc: Document = document): number {
  return px / zoomOf(doc);
}

function snapshot(): number {
  current ??= read();
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setUiZoom(zoom: number): void {
  const next = isZoomStep(zoom) ? zoom : 1;
  current = next;
  try {
    if (next === 1) globalThis.localStorage.removeItem(KEY);
    else globalThis.localStorage.setItem(KEY, String(next));
  } catch {
    // storage blocked: the zoom lasts until the page reloads
  }
  applyZoom(document, next);
  for (const listener of listeners) listener();
}

/** The next step in `direction` (+1 bigger, -1 smaller), or the same zoom at the end. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  const steps = ZOOM_STEPS as readonly number[];
  const index = steps.indexOf(zoom);
  const from = index === -1 ? steps.indexOf(1) : index;
  return steps[Math.min(steps.length - 1, Math.max(0, from + direction))] ?? 1;
}

/** Apply the remembered zoom before first paint (called from `main.tsx`). */
export function initUiZoom(): void {
  applyZoom(document, snapshot());
}

export function useUiZoom(): [number, (zoom: number) => void] {
  const zoom = useSyncExternalStore(subscribe, snapshot, () => 1);
  const set = useCallback((value: number) => setUiZoom(value), []);
  return [zoom, set];
}

/** Forget the cached zoom so the next read goes to storage again (tests). */
export function resetUiZoom(): void {
  current = null;
}
