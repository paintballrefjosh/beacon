import {
  AdditiveBlending,
  BufferGeometry,
  CanvasTexture,
  DoubleSide,
  Float32BufferAttribute,
  LinearFilter,
  ShaderMaterial,
  SRGBColorSpace,
  Uniform,
  Vector3,
} from 'three';
import type { Texture } from 'three';

/** Anything with a GPU footprint. */
export interface Disposable {
  dispose(): void;
}

/** Collects what a layer creates so one call releases it all (and tests can count). */
export class ResourceBag {
  readonly #items = new Set<Disposable>();

  track<T extends Disposable>(item: T): T {
    this.#items.add(item);
    return item;
  }

  release(item: Disposable): void {
    if (this.#items.delete(item)) item.dispose();
  }

  get size(): number {
    return this.#items.size;
  }

  dispose(): void {
    for (const item of this.#items) item.dispose();
    this.#items.clear();
  }
}

// ---- beam cone ------------------------------------------------------------------------------

/**
 * A unit cone: apex at the origin, axis along -Y, radius 1 and length 1 at the far end, no
 * caps. Scaled `(r, length, r)` it is any beam. The normals are those of the unit cone, so the
 * normal matrix of a non-uniformly scaled mesh gives the right ones (the shader needs them for
 * the soft rim).
 */
export function createBeamGeometry(segments: number): BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const root2 = Math.SQRT1_2;
  // Rim vertices 0..segments (the last repeats the first), then one apex vertex per segment
  // whose normal points at the middle of its segment.
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    positions.push(Math.cos(a), -1, Math.sin(a));
    normals.push(Math.cos(a) * root2, root2, Math.sin(a) * root2);
  }
  for (let i = 0; i < segments; i++) {
    const a = ((i + 0.5) / segments) * Math.PI * 2;
    positions.push(0, 0, 0);
    normals.push(Math.cos(a) * root2, root2, Math.sin(a) * root2);
    indices.push(segments + 1 + i, i, i + 1);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new Float32BufferAttribute(normals, 3));
  geometry.setIndex(indices);
  geometry.boundingSphere = null;
  return geometry;
}

const BEAM_VERTEX = /* glsl */ `
  varying float vAlong;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vAxis;
  void main() {
    vAlong = clamp(-position.y, 0.0, 1.0);
    vAxis = normalize((modelViewMatrix * vec4(0.0, -1.0, 0.0, 0.0)).xyz);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

// Soft along the length (bright at the lens, fading toward the floor) and to the rim: the
// cone's silhouette fades because the surface turns away from the camera there.
const BEAM_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vAlong;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vAxis;
  void main() {
    float facing = abs(dot(normalize(vNormal), normalize(vView)));
    float rim = pow(facing, 1.6);
    float along = 0.28 + 0.72 * pow(1.0 - vAlong, 1.35);
    float nearLens = smoothstep(0.0, 0.05, vAlong);
    // Looking straight down the beam stacks the whole length: thin it out so it does not blow out.
    float axial = abs(dot(normalize(vAxis), normalize(vView)));
    float a = uOpacity * rim * along * nearLens * (1.0 - 0.72 * axial * axial);
    gl_FragColor = vec4(uColor, a);
  }
`;

/** The two uniforms of the beam and spot materials, typed. */
export interface LightUniforms {
  uColor: Uniform<Vector3>;
  uOpacity: Uniform<number>;
}

export function lightUniforms(material: ShaderMaterial): LightUniforms {
  return material.uniforms as unknown as LightUniforms;
}

export function createBeamMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { uColor: new Uniform(new Vector3(1, 1, 1)), uOpacity: new Uniform(0) },
    vertexShader: BEAM_VERTEX,
    fragmentShader: BEAM_FRAGMENT,
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    blending: AdditiveBlending,
  });
}

const SPOT_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SPOT_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    float d = length(vUv * 2.0 - 1.0);
    float a = uOpacity * pow(1.0 - smoothstep(0.15, 1.0, d), 1.4);
    gl_FragColor = vec4(uColor, a);
  }
`;

/** The lit spot on the floor: a soft-edged disc (scaled to an ellipse by its mesh). */
export function createSpotMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { uColor: new Uniform(new Vector3(1, 1, 1)), uOpacity: new Uniform(0) },
    vertexShader: SPOT_VERTEX,
    fragmentShader: SPOT_FRAGMENT,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
}

// ---- small canvas textures ------------------------------------------------------------------

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function textureOf(canvas: HTMLCanvasElement): CanvasTexture {
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.generateMipmaps = false;
  return texture;
}

/** A white radial falloff for the lens glow sprite. Null when there is no 2D canvas. */
export function createGlowTexture(): CanvasTexture | null {
  const ctx = canvasOf(64, 64).getContext('2d');
  if (!ctx) return null;
  const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 64, 64);
  return textureOf(ctx.canvas);
}

/** A ring for the selection outline. */
export function createRingTexture(): CanvasTexture | null {
  const ctx = canvasOf(128, 128).getContext('2d');
  if (!ctx) return null;
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 7;
  ctx.beginPath();
  ctx.arc(64, 64, 54, 0, Math.PI * 2);
  ctx.stroke();
  return textureOf(ctx.canvas);
}

export interface TextStyle {
  color: string;
  outline?: string;
  /** Pixel height of the canvas; the width follows the text. */
  height?: number;
  weight?: string;
}

/** Text on a transparent canvas texture, with its aspect ratio (width / height). */
export function createTextTexture(
  text: string,
  style: TextStyle,
): { texture: CanvasTexture; aspect: number } | null {
  const height = style.height ?? 64;
  const measure = canvasOf(8, 8).getContext('2d');
  if (!measure) return null;
  const font = `${style.weight ?? '700'} ${Math.round(height * 0.72)}px system-ui, sans-serif`;
  measure.font = font;
  const width = Math.max(height, Math.ceil(measure.measureText(text).width) + height * 0.5);
  const canvas = canvasOf(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (style.outline) {
    ctx.lineJoin = 'round';
    ctx.lineWidth = height * 0.16;
    ctx.strokeStyle = style.outline;
    ctx.strokeText(text, width / 2, height / 2 + 2);
  }
  ctx.fillStyle = style.color;
  ctx.fillText(text, width / 2, height / 2 + 2);
  return { texture: textureOf(canvas), aspect: width / height };
}

export type { Texture };
