import { CanvasTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace } from 'three';
import type { Texture } from 'three';
import { PROCEDURAL_PREFIX } from '../gobo.js';

/** Side of the square gobo masks in pixels. */
export const GOBO_SIZE = 256;

/** Loads the mask texture behind a key (a URL, or `proc:<pattern>`). */
export type GoboLoader = (key: string) => Promise<Texture>;

interface Entry {
  refs: number;
  texture: Texture | null;
  loading: boolean;
  failed: boolean;
}

/**
 * Gobo masks by key (the picture's URL, or `proc:<pattern>` for the built-in ones). A texture
 * is loaded once however many fixtures project it, counted by {@link acquire} / {@link release}
 * and disposed the moment the last user lets go (a load still in flight is discarded when it
 * arrives). The mask is in the **alpha** channel: light passes where it is opaque.
 */
export class GoboTextureCache {
  readonly #entries = new Map<string, Entry>();
  readonly #loader: GoboLoader;
  readonly #onChange: () => void;

  constructor(loader: GoboLoader = defaultGoboLoader, onChange: () => void = () => undefined) {
    this.#loader = loader;
    this.#onChange = onChange;
  }

  /** Use a texture: starts loading it when nobody has yet. */
  acquire(key: string): void {
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = { refs: 0, texture: null, loading: false, failed: false };
      this.#entries.set(key, entry);
    }
    entry.refs++;
    if (entry.texture || entry.loading || entry.failed) return;
    entry.loading = true;
    const created = entry;
    this.#loader(key).then(
      (texture) => {
        created.loading = false;
        if (this.#entries.get(key) !== created || created.refs <= 0) {
          texture.dispose();
          return;
        }
        created.texture = texture;
        this.#onChange();
      },
      () => {
        created.loading = false;
        created.failed = true;
      },
    );
  }

  /** Stop using a texture; it is disposed once nobody does. */
  release(key: string): void {
    const entry = this.#entries.get(key);
    if (!entry) return;
    entry.refs--;
    if (entry.refs > 0) return;
    this.#entries.delete(key);
    entry.texture?.dispose();
    entry.texture = null;
  }

  /** The loaded texture, `null` while loading, after a failure or when not acquired. */
  texture(key: string): Texture | null {
    return this.#entries.get(key)?.texture ?? null;
  }

  /** Keys with a texture or a load in flight. */
  keys(): string[] {
    return [...this.#entries.keys()];
  }

  /** Keys whose texture is loaded. */
  loadedKeys(): string[] {
    return [...this.#entries].filter(([, e]) => e.texture).map(([k]) => k);
  }

  get size(): number {
    return this.#entries.size;
  }

  dispose(): void {
    for (const entry of this.#entries.values()) {
      entry.texture?.dispose();
      entry.refs = 0;
      entry.texture = null;
    }
    this.#entries.clear();
  }
}

// ---- default loader --------------------------------------------------------------------------

export const defaultGoboLoader: GoboLoader = async (key) => {
  const canvas = key.startsWith(PROCEDURAL_PREFIX)
    ? proceduralGobo(key.slice(PROCEDURAL_PREFIX.length), GOBO_SIZE)
    : await rasterizeGobo(key, GOBO_SIZE);
  if (!canvas) throw new Error('no 2D canvas for a gobo');
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = NoColorSpace;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = true;
  return texture;
};

function makeCanvas(
  size: number,
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return ctx ? { canvas, ctx } : null;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`cannot load ${url}`));
    image.src = url;
  });
}

/**
 * Turn the pixels of a gobo picture into a mask (white with the mask as alpha): an image that
 * has transparency masks by its alpha (shapes drawn on a clear background); an opaque one by
 * its brightness, inverted when most of it is bright (dark shapes on a white sheet). Exported
 * for tests.
 */
export function maskPixels(data: Uint8ClampedArray): void {
  let minAlpha = 255;
  let sum = 0;
  const pixels = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] as number;
    if (a < minAlpha) minAlpha = a;
    sum += ((data[i] as number) + (data[i + 1] as number) + (data[i + 2] as number)) / 3;
  }
  const alphaMask = minAlpha < 250;
  const invert = !alphaMask && sum / Math.max(1, pixels) > 153;
  for (let i = 0; i < data.length; i += 4) {
    let mask: number;
    if (alphaMask) mask = data[i + 3] as number;
    else {
      mask = ((data[i] as number) + (data[i + 1] as number) + (data[i + 2] as number)) / 3;
      if (invert) mask = 255 - mask;
    }
    data[i] = data[i + 1] = data[i + 2] = 255;
    data[i + 3] = mask;
  }
}

/** Draw a PNG or SVG into a square canvas (fitted, centred) and turn it into a mask. */
async function rasterizeGobo(url: string, size: number): Promise<HTMLCanvasElement | null> {
  const made = makeCanvas(size);
  if (!made) return null;
  const image = await loadImage(url);
  const w = image.naturalWidth > 0 ? image.naturalWidth : size;
  const h = image.naturalHeight > 0 ? image.naturalHeight : size;
  const scale = Math.min(size / w, size / h);
  const dw = w * scale;
  const dh = h * scale;
  made.ctx.drawImage(image, (size - dw) / 2, (size - dh) / 2, dw, dh);
  const pixels = made.ctx.getImageData(0, 0, size, size);
  maskPixels(pixels.data);
  made.ctx.putImageData(pixels, 0, 0);
  return made.canvas;
}

/** A small deterministic generator, so a pattern looks the same on every load. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The built-in patterns (white on transparent, inside the unit disc). `null` without a canvas. */
export function proceduralGobo(pattern: string, size: number): HTMLCanvasElement | null {
  const made = makeCanvas(size);
  if (!made) return null;
  const { canvas, ctx } = made;
  const c = size / 2;
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.beginPath();
  ctx.arc(c, c, c * 0.97, 0, Math.PI * 2);
  ctx.clip();
  ctx.fillStyle = '#fff';
  if (pattern === 'dots') {
    const step = size / 8;
    for (let row = -1; row < 10; row++) {
      for (let col = -1; col < 10; col++) {
        const x = col * step + (row % 2 === 0 ? 0 : step / 2) + step / 2;
        const y = row * step * 0.87 + step / 2;
        ctx.beginPath();
        ctx.arc(x, y, step * 0.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (pattern === 'lines') {
    const step = size / 9;
    for (let i = 0; i < 10; i++) ctx.fillRect(i * step, 0, step * 0.5, size);
  } else if (pattern === 'breakup') {
    const random = mulberry32(7);
    for (let i = 0; i < 46; i++) {
      const x = random() * size;
      const y = random() * size;
      const r = size * (0.04 + random() * 0.1);
      const gradient = ctx.createRadialGradient(x, y, 0, x, y, r);
      gradient.addColorStop(0, 'rgba(255,255,255,1)');
      gradient.addColorStop(0.6, 'rgba(255,255,255,0.85)');
      gradient.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = gradient;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    }
  } else {
    ctx.fillRect(0, 0, size, size);
  }
  ctx.restore();
  return canvas;
}
