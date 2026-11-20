import {
  AdditiveBlending,
  BoxGeometry,
  CylinderGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
} from 'three';
import type { BufferGeometry, ShaderMaterial, Texture } from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { FixtureLookStore } from '../../plan/look-store.js';
import type { FixtureLook } from '../../plan/visual.js';
import { resolveAim, beamDirection } from '../aim.js';
import type { Aim } from '../aim.js';
import {
  MAX_BEAM_LENGTH_M,
  beamAngleDeg,
  beamOpacity,
  emits,
  floorDistance,
  glowStrength,
  spotEllipse,
  spotOpacity,
  strobeGain,
} from '../beam.js';
import { rotationToThree, venueToThree } from '../coords.js';
import { sameVizFixture } from '../fixture-model.js';
import type { VizFixture } from '../fixture-model.js';
import type { VizQuality } from '../prefs.js';
import type { FrameInfo, SceneContext, SceneLayer } from './layer.js';
import {
  ResourceBag,
  createBeamGeometry,
  createBeamMaterial,
  createGlowTexture,
  createRingTexture,
  createSpotMaterial,
  lightUniforms,
  createTextTexture,
} from './resources.js';

/** One fixture as actually applied to the three.js objects (the debug / e2e view). */
export interface AppliedFixture {
  number: number;
  id: string;
  intensity: number;
  color: [number, number, number];
  panDeg: number;
  tiltDeg: number;
  beamAngleDeg: number;
  visible: boolean;
  selected: boolean;
}

/** Time constants (seconds) of the easing between two 30 Hz states. */
const TAU_LIGHT = 0.05;
const TAU_MOVE = 0.09;
const EPS_LIGHT = 0.002;
const EPS_DEG = 0.05;
const RAD = Math.PI / 180;
export const SEGMENTS: Readonly<Record<VizQuality, number>> = { low: 12, high: 32 };

const SELECT_COLOR = 0xffb84d;

interface Sample {
  intensity: number;
  r: number;
  g: number;
  b: number;
  panDeg: number;
  tiltDeg: number;
  angleDeg: number;
}

/** Everything the scene keeps per fixture. */
class FixtureNode {
  readonly group = new Group();
  readonly anchor: Group;
  readonly panGroup: Group | null;
  readonly beam: Mesh;
  readonly beamMaterial: ShaderMaterial;
  readonly spot: Mesh;
  readonly spotMaterial: ShaderMaterial;
  readonly glow: Sprite;
  readonly glowMaterial: SpriteMaterial;
  readonly label: Sprite | null;
  readonly selection: Sprite;
  readonly lens: number;
  readonly own: Set<{ dispose(): void }> = new Set();
  /** The look last applied to the target, to skip unchanged ones. */
  look: FixtureLook | undefined;
  initialised = false;
  strobeHz = 0;
  selected = false;
  readonly target: Sample = { intensity: 0, r: 1, g: 1, b: 1, panDeg: 0, tiltDeg: 0, angleDeg: 25 };
  readonly current: Sample = {
    intensity: 0,
    r: 1,
    g: 1,
    b: 1,
    panDeg: 0,
    tiltDeg: 0,
    angleDeg: 25,
  };
  /** Beam visible as last applied (debug). */
  visible = false;

  constructor(
    readonly fixture: VizFixture,
    parts: Parts,
    readonly resources: ResourceBag,
  ) {
    const { kind } = fixture;
    const size = fixture.sizeM;
    this.group.name = `fixture-${fixture.number}`;

    if (kind === 'moving') {
      const base = new Mesh(parts.moverBase, parts.bodyDark);
      base.scale.setScalar(size);
      const yoke = new Mesh(parts.moverYoke, parts.bodyMid);
      yoke.scale.setScalar(size);
      const head = new Mesh(parts.moverHead, parts.bodyLight);
      head.scale.setScalar(size);
      this.panGroup = new Group();
      this.anchor = new Group();
      this.panGroup.add(yoke, this.anchor);
      this.anchor.add(head);
      this.group.add(base, this.panGroup);
      this.lens = 0.47 * size;
    } else if (kind === 'par') {
      const body = new Mesh(parts.par, parts.bodyMid);
      body.scale.setScalar(size);
      this.group.add(body);
      this.panGroup = null;
      this.anchor = this.group;
      this.lens = 0.37 * size;
    } else if (kind === 'bar') {
      const thickness = Math.min(0.12, fixture.widthM);
      const body = new Mesh(parts.box, parts.bodyMid);
      body.scale.set(size, thickness, fixture.widthM);
      this.group.add(body);
      this.panGroup = null;
      this.anchor = this.group;
      this.lens = thickness / 2 + 0.01;
    } else {
      const body = new Mesh(parts.box, parts.bodyMid);
      body.scale.setScalar(size);
      this.group.add(body);
      this.panGroup = null;
      this.anchor = this.group;
      this.lens = size / 2 + 0.01;
    }

    // Beam cone, parented to the head so it follows pan and tilt without any maths.
    this.beamMaterial = createBeamMaterial();
    this.beam = new Mesh(parts.beam, this.beamMaterial);
    this.beam.position.y = -this.lens;
    this.beam.frustumCulled = false;
    this.beam.renderOrder = 2;
    this.beam.visible = false;
    this.anchor.add(this.beam);
    this.own.add(this.beamMaterial);

    // Floor spot (world space: added to the rig by the layer, not to the group).
    this.spotMaterial = createSpotMaterial();
    this.spot = new Mesh(parts.spot, this.spotMaterial);
    this.spot.frustumCulled = false;
    this.spot.renderOrder = 1;
    this.spot.visible = false;
    this.own.add(this.spotMaterial);

    // Lens glow.
    this.glowMaterial = new SpriteMaterial({
      map: parts.glowTexture ?? null,
      color: 0xffffff,
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      opacity: 0,
    });
    this.glow = new Sprite(this.glowMaterial);
    this.glow.position.y = -this.lens;
    this.glow.renderOrder = 3;
    this.glow.visible = false;
    this.anchor.add(this.glow);
    this.own.add(this.glowMaterial);

    // Number label.
    const text = createTextTexture(String(fixture.number), {
      color: '#e8edf2',
      outline: '#05070a',
      height: 64,
    });
    if (text) {
      const material = new SpriteMaterial({
        map: text.texture,
        transparent: true,
        depthTest: false,
        sizeAttenuation: false,
      });
      this.label = new Sprite(material);
      const h = 0.028;
      this.label.scale.set(h * text.aspect, h, 1);
      this.label.position.y = 0.45 * Math.max(size, 0.3) + 0.2;
      this.label.renderOrder = 10;
      this.group.add(this.label);
      this.own.add(material);
      this.own.add(text.texture);
    } else {
      this.label = null;
    }

    // Selection ring.
    const ring = new SpriteMaterial({
      map: parts.ringTexture ?? null,
      color: SELECT_COLOR,
      transparent: true,
      depthTest: false,
    });
    this.selection = new Sprite(ring);
    const ringSize = Math.max(0.8, size * 2.6);
    this.selection.scale.set(ringSize, ringSize, 1);
    this.selection.renderOrder = 9;
    this.selection.visible = false;
    this.group.add(this.selection);
    this.own.add(ring);

    // Position / orientation of the whole fixture.
    const p = venueToThree(fixture.position.x, fixture.position.y, fixture.position.z);
    this.group.position.set(p[0], p[1], p[2]);
    const m = rotationToThree(fixture.matrix);
    this.group.quaternion.setFromRotationMatrix(
      new Matrix4().set(m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, 0, 0, 0, 1),
    );
  }

  dispose(): void {
    for (const item of this.own) this.resources.release(item);
    this.own.clear();
  }
}

/** Shared geometries and materials of the layer. */
interface Parts {
  par: BufferGeometry;
  box: BufferGeometry;
  moverBase: BufferGeometry;
  moverYoke: BufferGeometry;
  moverHead: BufferGeometry;
  beam: BufferGeometry;
  spot: BufferGeometry;
  bodyDark: MeshStandardMaterial;
  bodyMid: MeshStandardMaterial;
  bodyLight: MeshStandardMaterial;
  glowTexture: Texture | null;
  ringTexture: Texture | null;
}

const scratchAim: Aim = { panDeg: 0, tiltDeg: 0 };
const scratchDir = new Float64Array(3);

function at(g: BufferGeometry, x: number, y: number, z: number): BufferGeometry {
  g.translate(x, y, z);
  return g;
}

/**
 * The fixtures: low-poly bodies (moving head with a yoke that really pans and a head that
 * tilts, PAR can, bar, fallback box), a soft additive beam cone, a lit spot on the floor, a
 * lens glow, a number label and a selection ring each. Looks come from a
 * {@link FixtureLookStore} (the same store the 2D plan draws from); only fixtures whose look
 * changed are touched, and values ease toward the new state so a 30 Hz stream looks smooth.
 */
export class FixtureLayer implements SceneLayer {
  readonly id = 'fixtures';
  readonly #resources = new ResourceBag();
  readonly #rig = new Group();
  readonly #spots = new Group();
  readonly #nodes = new Map<string, FixtureNode>();
  readonly #active = new Set<FixtureNode>();
  readonly #parts: Parts;
  #context: SceneContext | null = null;
  #store: FixtureLookStore | null = null;
  #unsubscribe: (() => void) | null = null;
  #quality: VizQuality = 'high';
  #beams = true;
  #labels = true;
  #selection: ReadonlySet<string> = new Set();
  #beamGeometry: BufferGeometry;
  #timeSec = 0;

  constructor() {
    const res = this.#resources;
    this.#rig.name = 'fixtures';
    this.#spots.name = 'floor-spots';
    const track = <T extends BufferGeometry>(g: T): T => res.track(g);
    const parBody = new CylinderGeometry(0.5, 0.46, 0.72, 20);
    const parBracket = at(new BoxGeometry(1.15, 0.1, 0.3), 0, 0.42, 0);
    const par = track(mergeGeometries([parBody, parBracket]));
    const moverBase = track(
      mergeGeometries([
        at(new BoxGeometry(0.95, 0.22, 0.95), 0, 0.7, 0),
        at(new CylinderGeometry(0.28, 0.34, 0.16, 16), 0, 0.52, 0),
      ]),
    );
    const moverYoke = track(
      mergeGeometries([
        at(new BoxGeometry(0.12, 1.0, 0.46), -0.55, 0.1, 0),
        at(new BoxGeometry(0.12, 1.0, 0.46), 0.55, 0.1, 0),
        at(new BoxGeometry(1.22, 0.14, 0.46), 0, 0.6, 0),
      ]),
    );
    const moverHead = track(
      mergeGeometries([
        new CylinderGeometry(0.4, 0.34, 0.9, 20),
        at(new CylinderGeometry(0.43, 0.43, 0.12, 20), 0, 0.18, 0),
      ]),
    );
    const flat = track(new PlaneGeometry(2, 2));
    flat.rotateX(-Math.PI / 2);
    this.#beamGeometry = res.track(createBeamGeometry(SEGMENTS.high));
    this.#parts = {
      par,
      box: track(new BoxGeometry(1, 1, 1)),
      moverBase,
      moverYoke,
      moverHead,
      beam: this.#beamGeometry,
      spot: flat,
      bodyDark: res.track(
        new MeshStandardMaterial({ color: 0x1b2027, roughness: 0.7, metalness: 0.3 }),
      ),
      bodyMid: res.track(
        new MeshStandardMaterial({ color: 0x2c343e, roughness: 0.55, metalness: 0.4 }),
      ),
      bodyLight: res.track(
        new MeshStandardMaterial({ color: 0x3b4551, roughness: 0.5, metalness: 0.4 }),
      ),
      glowTexture: null,
      ringTexture: null,
    };
    const glow = createGlowTexture();
    if (glow) this.#parts.glowTexture = res.track(glow);
    const ring = createRingTexture();
    if (ring) this.#parts.ringTexture = res.track(ring);
  }

  attach(context: SceneContext): void {
    this.#context = context;
    context.scene.add(this.#rig, this.#spots);
  }

  get count(): number {
    return this.#nodes.size;
  }

  // ---- configuration ---------------------------------------------------------------------

  /** Make the layer show exactly these fixtures: add, move, rebuild and remove as needed. */
  setFixtures(list: readonly VizFixture[]): void {
    const seen = new Set<string>();
    for (const fixture of list) {
      seen.add(fixture.id);
      const existing = this.#nodes.get(fixture.id);
      if (existing && sameVizFixture(existing.fixture, fixture)) continue;
      const previous = existing?.look;
      if (existing) this.#remove(fixture.id);
      const node = new FixtureNode(fixture, this.#parts, this.#resources);
      node.target.angleDeg = node.current.angleDeg = beamAngleDeg(fixture.beamRangeDeg, null);
      for (const item of node.own) this.#resources.track(item);
      this.#nodes.set(fixture.id, node);
      this.#rig.add(node.group);
      this.#spots.add(node.spot);
      node.beam.geometry = this.#beamGeometry;
      if (node.label) node.label.visible = this.#labels;
      node.selected = this.#selection.has(fixture.id);
      node.selection.visible = node.selected;
      // A rebuilt fixture keeps what it was showing.
      if (previous) this.#applyLook(node, previous);
    }
    for (const id of [...this.#nodes.keys()]) if (!seen.has(id)) this.#remove(id);
    this.#syncLooks();
    this.#context?.requestRender();
  }

  /** Follow a look store (Live stream or Preview); `null` shows every fixture dark. */
  bindStore(store: FixtureLookStore | null): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#store = store;
    if (store) this.#unsubscribe = store.subscribe(() => this.#syncLooks());
    this.#syncLooks();
  }

  setSelection(ids: Iterable<string>): void {
    this.#selection = new Set(ids);
    for (const node of this.#nodes.values()) {
      const selected = this.#selection.has(node.fixture.id);
      if (selected === node.selected) continue;
      node.selected = selected;
      node.selection.visible = selected;
    }
    this.#context?.requestRender();
  }

  setLabels(on: boolean): void {
    this.#labels = on;
    for (const node of this.#nodes.values()) if (node.label) node.label.visible = on;
    this.#context?.requestRender();
  }

  setBeams(on: boolean): void {
    this.#beams = on;
    for (const node of this.#nodes.values()) this.#apply(node, this.#timeSec);
    this.#context?.requestRender();
  }

  setQuality(quality: VizQuality): void {
    if (quality === this.#quality) return;
    this.#quality = quality;
    const old = this.#beamGeometry;
    this.#beamGeometry = this.#resources.track(createBeamGeometry(SEGMENTS[quality]));
    this.#parts.beam = this.#beamGeometry;
    for (const node of this.#nodes.values()) {
      node.beam.geometry = this.#beamGeometry;
      this.#apply(node, this.#timeSec);
    }
    this.#resources.release(old);
    this.#context?.requestRender();
  }

  // ---- looks -----------------------------------------------------------------------------

  #syncLooks(): void {
    const store = this.#store;
    let changed = false;
    for (const node of this.#nodes.values()) {
      const look = store?.get(node.fixture.id);
      if (this.#applyLook(node, look)) changed = true;
    }
    if (changed) this.#context?.requestRender();
  }

  /** Set the targets for a look; returns whether anything changed. */
  #applyLook(node: FixtureNode, look: FixtureLook | undefined): boolean {
    const previous = node.look;
    // Nothing known yet and nothing arrived: the fixture just stays dark.
    if (!look && !node.initialised) return false;
    if (previous === look && node.initialised) return false;
    if (previous && look && sameLook(previous, look) && node.initialised) {
      node.look = look;
      return false;
    }
    node.look = look;
    const { fixture, target } = node;
    if (!look) {
      target.intensity = 0;
      node.strobeHz = 0;
    } else {
      const on = emits(look);
      target.intensity = on ? look.intensity : 0;
      // Colour keeps its last value while dark, so a fade-out does not drift to white.
      if (on) {
        target.r = srgbOf(look.hex, 1);
        target.g = srgbOf(look.hex, 3);
        target.b = srgbOf(look.hex, 5);
      }
      resolveAim(scratchAim, fixture.aim, fixture.ranges, look.pan, look.tilt);
      target.panDeg = scratchAim.panDeg;
      target.tiltDeg = scratchAim.tiltDeg;
      target.angleDeg = beamAngleDeg(fixture.beamRangeDeg, look.zoom);
      node.strobeHz = on ? look.strobeHz : 0;
    }
    if (!node.initialised) {
      // The first real look is shown as it is, not eased in from the pose of an idle fixture.
      Object.assign(node.current, target);
      node.initialised = true;
      this.#apply(node, this.#timeSec);
    } else if (node.current.intensity < EPS_LIGHT && target.intensity > 0) {
      // Coming up from dark: show the right colour at once, and fade the level in.
      node.current.r = target.r;
      node.current.g = target.g;
      node.current.b = target.b;
      this.#apply(node, this.#timeSec);
    }
    this.#active.add(node);
    return true;
  }

  // ---- frame -----------------------------------------------------------------------------

  update(frame: FrameInfo): boolean {
    this.#timeSec = frame.timeSec;
    if (this.#active.size === 0) return false;
    const kLight = 1 - Math.exp(-frame.dt / TAU_LIGHT);
    const kMove = 1 - Math.exp(-frame.dt / TAU_MOVE);
    for (const node of this.#active) {
      const settled = step(node, kLight, kMove);
      this.#apply(node, frame.timeSec);
      if (settled && node.strobeHz <= 0) this.#active.delete(node);
    }
    return this.#active.size > 0;
  }

  /** Write the current sample into the three.js objects. */
  #apply(node: FixtureNode, timeSec: number): void {
    const { fixture, current: c, beamMaterial, spotMaterial } = node;
    const aimed = node.panGroup !== null;
    if (node.panGroup) {
      node.panGroup.rotation.y = c.panDeg * RAD;
      node.anchor.rotation.x = -c.tiltDeg * RAD;
    }
    const gain = strobeGain(node.strobeHz, timeSec);
    const lit = c.intensity >= EPS_LIGHT / 2 && gain > 0;
    const showBeam = lit && this.#beams;

    // Direction in venue axes (pan/tilt on top of the fixture rotation) for the length and spot.
    beamDirection(scratchDir, fixture.matrix, aimed ? c.panDeg : 0, aimed ? c.tiltDeg : 0);
    const dirX = scratchDir[0] as number;
    const dirY = scratchDir[1] as number;
    const dirZ = scratchDir[2] as number;
    const lens = node.lens;
    const originZ = fixture.position.z + dirZ * lens;
    const hit = floorDistance(originZ, dirZ);
    const length = Math.min(hit ?? MAX_BEAM_LENGTH_M, MAX_BEAM_LENGTH_M);
    const radius = length * Math.tan((c.angleDeg * RAD) / 2);
    const opacity = beamOpacity(c.intensity * gain, c.angleDeg);

    node.beam.visible = showBeam;
    node.visible = showBeam;
    if (showBeam) {
      node.beam.scale.set(radius, length, radius);
      const beamUniforms = lightUniforms(beamMaterial);
      beamUniforms.uColor.value.set(c.r, c.g, c.b);
      beamUniforms.uOpacity.value = opacity;
    }

    const spotVisible = showBeam && hit !== null && lens + hit <= MAX_BEAM_LENGTH_M;
    node.spot.visible = spotVisible;
    if (spotVisible && hit !== null) {
      const total = lens + hit;
      const ellipse = spotEllipse(hit, c.angleDeg, dirZ);
      const px = fixture.position.x + dirX * total;
      const py = fixture.position.y + dirY * total;
      node.spot.position.set(px, 0.012, -py);
      // Local +x of the spot plane follows the beam's horizontal direction (three.js axes).
      node.spot.rotation.set(0, Math.atan2(dirY, dirX), 0);
      node.spot.scale.set(ellipse.major, 1, ellipse.minor);
      const spotUniforms = lightUniforms(spotMaterial);
      spotUniforms.uColor.value.set(c.r, c.g, c.b);
      spotUniforms.uOpacity.value = spotOpacity(c.intensity * gain, c.angleDeg);
    }

    // Lens glow.
    const glow = this.#quality === 'high' && lit ? glowStrength(c.intensity) : 0;
    node.glow.visible = glow > 0;
    if (glow > 0) {
      const size = Math.max(0.25, fixture.sizeM * 1.2) * (0.6 + 0.8 * glow);
      node.glow.scale.set(size, size, 1);
      node.glowMaterial.color.setRGB(c.r, c.g, c.b, SRGBColorSpace);
      node.glowMaterial.opacity = Math.min(1, 0.3 + 0.7 * glow) * gain;
    }
  }

  // ---- queries ---------------------------------------------------------------------------

  /** The fixture closest to a screen point, within `maxPx` of its centre. */
  pick(
    project: (x: number, y: number, z: number) => { x: number; y: number; z: number } | null,
    px: number,
    py: number,
    maxPx: number,
  ): string | null {
    let best: string | null = null;
    let bestDistance = maxPx;
    for (const node of this.#nodes.values()) {
      const p = node.group.position;
      const screen = project(p.x, p.y, p.z);
      if (!screen) continue;
      const distance = Math.hypot(screen.x - px, screen.y - py);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = node.fixture.id;
      }
    }
    return best;
  }

  /** Every fixture as applied to the three.js objects (debug / e2e). */
  applied(): AppliedFixture[] {
    return [...this.#nodes.values()]
      .map((node) => ({
        number: node.fixture.number,
        id: node.fixture.id,
        intensity: round(node.current.intensity),
        color: [round(node.current.r), round(node.current.g), round(node.current.b)] as [
          number,
          number,
          number,
        ],
        panDeg: round(node.current.panDeg, 100),
        tiltDeg: round(node.current.tiltDeg, 100),
        beamAngleDeg: round(node.current.angleDeg, 100),
        visible: node.visible,
        selected: node.selected,
      }))
      .sort((a, b) => a.number - b.number);
  }

  /** World (three.js) centre of a fixture's floor spot, `null` when it has none showing. */
  spotCenter(number: number): [number, number, number] | null {
    for (const node of this.#nodes.values()) {
      if (node.fixture.number !== number || !node.spot.visible) continue;
      const p = node.spot.position;
      return [p.x, p.y, p.z];
    }
    return null;
  }

  /** World (three.js) position of a fixture by number. */
  worldPosition(number: number): [number, number, number] | null {
    for (const node of this.#nodes.values()) {
      if (node.fixture.number !== number) continue;
      const p = node.group.position;
      return [p.x, p.y, p.z];
    }
    return null;
  }

  /** The head object whose world orientation is the beam (tests compare it with the maths). */
  beamAnchor(id: string): Group | null {
    return this.#nodes.get(id)?.anchor ?? null;
  }

  positions(): { x: number; y: number; z: number }[] {
    return [...this.#nodes.values()].map((n) => ({ ...n.fixture.position }));
  }

  get animating(): boolean {
    return this.#active.size > 0;
  }

  /** Tracked GPU resources alive (diagnostics, leak tests). */
  get resourceCount(): number {
    return this.#resources.size;
  }

  // ---- teardown --------------------------------------------------------------------------

  #remove(id: string): void {
    const node = this.#nodes.get(id);
    if (!node) return;
    this.#nodes.delete(id);
    this.#active.delete(node);
    node.group.removeFromParent();
    node.spot.removeFromParent();
    node.dispose();
  }

  dispose(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    for (const id of [...this.#nodes.keys()]) this.#remove(id);
    this.#rig.removeFromParent();
    this.#spots.removeFromParent();
    this.#resources.dispose();
    this.#context = null;
  }
}

// ---- helpers --------------------------------------------------------------------------------

const round = (v: number, factor = 1000): number => Math.round(v * factor) / factor;

/** One channel of `#rrggbb`, 0..1. `start` is the index of its first hex digit. */
function srgbOf(hex: string, start: number): number {
  return parseInt(hex.slice(start, start + 2), 16) / 255;
}

function sameLook(a: FixtureLook, b: FixtureLook): boolean {
  return (
    a.intensity === b.intensity &&
    a.hex === b.hex &&
    a.pan === b.pan &&
    a.tilt === b.tilt &&
    a.zoom === b.zoom &&
    a.strobeHz === b.strobeHz &&
    a.shutterClosed === b.shutterClosed
  );
}

/** Ease `current` toward `target`; returns true once everything is settled (and snapped). */
function step(node: FixtureNode, kLight: number, kMove: number): boolean {
  const { current: c, target: t } = node;
  let settled = true;
  const ease = (from: number, to: number, k: number, eps: number): number => {
    const d = to - from;
    if (Math.abs(d) <= eps) return to;
    settled = false;
    return from + d * k;
  };
  c.intensity = ease(c.intensity, t.intensity, kLight, EPS_LIGHT);
  c.r = ease(c.r, t.r, kLight, EPS_LIGHT);
  c.g = ease(c.g, t.g, kLight, EPS_LIGHT);
  c.b = ease(c.b, t.b, kLight, EPS_LIGHT);
  c.panDeg = ease(c.panDeg, t.panDeg, kMove, EPS_DEG);
  c.tiltDeg = ease(c.tiltDeg, t.tiltDeg, kMove, EPS_DEG);
  c.angleDeg = ease(c.angleDeg, t.angleDeg, kMove, EPS_DEG);
  return settled;
}
