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

/**
 * Uniforms every beam and spot material of the layer shares (one object each, so setting them
 * once per frame updates every fixture): the clock for the haze drift and gobo spin, the haze
 * strength 0..1 (0 = clear air) and whether the haze drifts (off in low quality).
 */
export interface SharedUniforms {
  uTime: Uniform<number>;
  uHaze: Uniform<number>;
  uNoise: Uniform<number>;
}

export function createSharedUniforms(): SharedUniforms {
  return { uTime: new Uniform(0), uHaze: new Uniform(0), uNoise: new Uniform(1) };
}

/** The per-material uniforms of the beam and spot materials, typed. */
export interface LightUniforms extends SharedUniforms {
  uColor: Uniform<Vector3>;
  uOpacity: Uniform<number>;
  /** Phase offset of the haze noise, so no two beams carry the same pattern. */
  uSeed: Uniform<number>;
  /** Gobo mask in its alpha channel; used while `uHasGobo` is 1. */
  uGobo: Uniform<Texture | null>;
  uHasGobo: Uniform<number>;
  /** Gobo rotation in radians and spin in radians per second. */
  uGoboRot: Uniform<number>;
  uGoboSpin: Uniform<number>;
}

export function lightUniforms(material: ShaderMaterial): LightUniforms {
  return material.uniforms as unknown as LightUniforms;
}

function lightUniformSet(shared: SharedUniforms, seed: number): Record<string, Uniform> {
  return {
    ...shared,
    uColor: new Uniform(new Vector3(1, 1, 1)),
    uOpacity: new Uniform(0),
    uSeed: new Uniform(seed),
    uGobo: new Uniform<Texture | null>(null),
    uHasGobo: new Uniform(0),
    uGoboRot: new Uniform(0),
    uGoboSpin: new Uniform(0),
  };
}

const BEAM_VERTEX = /* glsl */ `
  varying float vAlong;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vAxis;
  varying vec3 vLocal;
  varying vec2 vDir;
  void main() {
    vAlong = clamp(-position.y, 0.0, 1.0);
    vLocal = position;
    vDir = normal.xz;
    vAxis = normalize((modelViewMatrix * vec4(0.0, -1.0, 0.0, 0.0)).xyz);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vNormal = normalize(normalMatrix * normal);
    vView = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
  }
`;

// Without haze the cone is a very faint hint (the floor spot and lens glow carry the look); with
// haze it is a volumetric beam: it stays visible down its whole length, glows near the lens
// (scattering) and carries a slow drifting noise. The gobo adds a subtle striation by sampling
// the mask along the angle around the axis.
const BEAM_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform float uSeed;
  uniform float uTime;
  uniform float uHaze;
  uniform float uNoise;
  uniform sampler2D uGobo;
  uniform float uHasGobo;
  uniform float uGoboRot;
  uniform float uGoboSpin;
  varying float vAlong;
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vAxis;
  varying vec3 vLocal;
  varying vec2 vDir;

  float hash(vec3 p) {
    p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }
  float vnoise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash(i), hash(i + vec3(1.0, 0.0, 0.0)), f.x),
          mix(hash(i + vec3(0.0, 1.0, 0.0)), hash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
      mix(mix(hash(i + vec3(0.0, 0.0, 1.0)), hash(i + vec3(1.0, 0.0, 1.0)), f.x),
          mix(hash(i + vec3(0.0, 1.0, 1.0)), hash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
      f.z);
  }

  void main() {
    float facing = abs(dot(normalize(vNormal), normalize(vView)));
    float rim = pow(facing, 1.6);
    float clearAlong = 0.28 + 0.72 * pow(1.0 - vAlong, 1.35);
    float hazeAlong = 0.6 + 0.4 * (1.0 - vAlong);
    float along = mix(clearAlong, hazeAlong, uHaze);
    float gain = mix(0.1, 1.15, sqrt(uHaze));
    float nearLens = smoothstep(0.0, 0.05, vAlong);
    // Looking straight down the beam stacks the whole length: thin it out so it does not blow out.
    float axial = abs(dot(normalize(vAxis), normalize(vView)));
    float thin = 1.0 - 0.72 * axial * axial;
    float a = uOpacity * rim * along * gain * nearLens * thin;
    // Scattering glow around the lens.
    a += uOpacity * uHaze * 0.5 * exp(-vAlong * 7.0) * nearLens * rim * thin;
    if (uHaze > 0.0 && uNoise > 0.0) {
      vec3 np = vec3(vLocal.x * 2.2 + uSeed, vLocal.y * 2.6, vLocal.z * 2.2)
        + vec3(0.07, -0.11, 0.04) * uTime;
      float n = 0.62 * vnoise(np) + 0.38 * vnoise(np * 2.3 + 7.1);
      a *= 1.0 + uHaze * uNoise * (n - 0.5) * 1.5;
    }
    if (uHasGobo > 0.5) {
      float ang = atan(vDir.y, vDir.x) + uGoboRot + uGoboSpin * uTime;
      vec2 d = vec2(cos(ang), sin(ang));
      float m = 0.5 * (texture2D(uGobo, 0.5 + 0.2 * d).a + texture2D(uGobo, 0.5 + 0.4 * d).a);
      a *= mix(1.0, 0.3 + 1.0 * m, 0.7);
    }
    gl_FragColor = vec4(uColor, max(a, 0.0));
  }
`;

export function createBeamMaterial(shared: SharedUniforms, seed = 0): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: lightUniformSet(shared, seed),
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

// The spot is a soft disc; with a gobo it is the gobo's mask (rotated by its rotation and spin)
// inside a slightly softened circle, a little brighter because the light is concentrated.
const SPOT_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  uniform float uTime;
  uniform sampler2D uGobo;
  uniform float uHasGobo;
  uniform float uGoboRot;
  uniform float uGoboSpin;
  varying vec2 vUv;
  void main() {
    vec2 p = vUv * 2.0 - 1.0;
    float d = length(p);
    float a = pow(1.0 - smoothstep(0.15, 1.0, d), 1.4);
    if (uHasGobo > 0.5) {
      float r = uGoboRot + uGoboSpin * uTime;
      float c = cos(r);
      float s = sin(r);
      vec2 q = vec2(c * p.x - s * p.y, s * p.x + c * p.y);
      float m = texture2D(uGobo, q * 0.5 + 0.5).a;
      float edge = 1.0 - smoothstep(0.86, 1.0, d);
      a = edge * (0.78 + 0.22 * (1.0 - d * d)) * smoothstep(0.1, 0.9, m) * 1.2;
    }
    gl_FragColor = vec4(uColor, a * uOpacity);
  }
`;

/** The lit spot on the floor: a soft-edged disc (scaled to an ellipse by its mesh). */
export function createSpotMaterial(shared: SharedUniforms): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: lightUniformSet(shared, 0),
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
