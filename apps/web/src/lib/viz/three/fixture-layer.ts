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
  irisAngle,
  prismSpreadDeg,
  spotEllipse,
  spotOpacity,
  strobeGain,
} from '../beam.js';
import { goboKeyOf } from '../gobo.js';
import { rotationToThree, venueToThree } from '../coords.js';
import { sameVizFixture } from '../fixture-model.js';
import type { VizFixture } from '../fixture-model.js';
import type { VizQuality } from '../prefs.js';
import { GoboTextureCache } from './gobo-textures.js';
import type { GoboLoader } from './gobo-textures.js';
import type { FrameInfo, SceneContext, SceneLayer } from './layer.js';
import {
  ResourceBag,
  createBeamGeometry,
  createBeamMaterial,
  createGlowTexture,
  createRingTexture,
  createSharedUniforms,
  createSpotMaterial,
  lightUniforms,
  createTextTexture,
} from './resources.js';
import type { LightUniforms, SharedUniforms } from './resources.js';

/** One fixture as actually applied to the three.js objects (the debug / e2e view). */
export interface AppliedFixture {
  number: number;
  id: string;
  intensity: number;
  color: [number, number, number];
  panDeg: number;
  tiltDeg: number;
  /** The beam angle as drawn (zoom, narrowed by the iris). */
  beamAngleDeg: number;
  /** Iris closed fraction as drawn. */
  iris: number;
  strobeHz: number;
  /** Texture key of the gobo projected (picture URL or `proc:<pattern>`), `null` for none. */
  gobo: string | null;
  /** The gobo's mask is loaded and used by the shaders. */
  goboLoaded: boolean;
  goboRotationDeg: number;
  /** Three beams are drawn. */
  prism: boolean;
  visible: boolean;
  selected: boolean;
  /** Live holds values on the fixture (it carries the small "L"). */
  liveHeld: boolean;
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
  iris: number;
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
  /** The small "L" beside the number while Live holds values on the fixture. */
  readonly liveBadge: Sprite | null;
  readonly selection: Sprite;
  readonly lens: number;
  readonly own: Set<{ dispose(): void }> = new Set();
  /** The look last applied to the target, to skip unchanged ones. */
  look: FixtureLook | undefined;
  initialised = false;
  strobeHz = 0;
  selected = false;
  /** Texture key of the gobo this node holds in the cache, `null` for none. */
  goboKey: string | null = null;
  goboRad = 0;
  /** Gobo spin in radians per second. */
  goboSpin = 0;
  prism = false;
  /** The two outer beams of a prism (created the first time a prism shows). */
  extraBeams: Mesh[] | null = null;
  extraSpots: Mesh[] | null = null;
  readonly target: Sample = {
    intensity: 0,
    r: 1,
    g: 1,
    b: 1,
    panDeg: 0,
    tiltDeg: 0,
    angleDeg: 25,
    iris: 0,
  };
  readonly current: Sample = {
    intensity: 0,
    r: 1,
    g: 1,
    b: 1,
    panDeg: 0,
    tiltDeg: 0,
    angleDeg: 25,
    iris: 0,
  };
  /** Beam visible as last applied (debug). */
  visible = false;

  constructor(
    readonly fixture: VizFixture,
    parts: Parts,
    readonly resources: ResourceBag,
    shared: SharedUniforms,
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
    this.beamMaterial = createBeamMaterial(shared, fixture.number * 1.7);
    this.beam = new Mesh(parts.beam, this.beamMaterial);
    this.beam.position.y = -this.lens;
    this.beam.frustumCulled = false;
    this.beam.renderOrder = 2;
    this.beam.visible = false;
    this.anchor.add(this.beam);
    this.own.add(this.beamMaterial);

    // Floor spot (world space: added to the rig by the layer, not to the group).
    this.spotMaterial = createSpotMaterial(shared);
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

    // "Live is holding this fixture": a small amber L to the right of the number.
    const badge = createTextTexture('L', { color: '#ffcf5c', outline: '#05070a', height: 64 });
    if (badge) {
      const material = new SpriteMaterial({
        map: badge.texture,
        transparent: true,
        depthTest: false,
        sizeAttenuation: false,
      });
      this.liveBadge = new Sprite(material);
      const h = 0.022;
      const labelWidth = 0.028 * (text?.aspect ?? 1);
      const badgeWidth = h * badge.aspect;
      this.liveBadge.scale.set(badgeWidth, h, 1);
      // Pivot so the badge sits just right of the label, in screen space at any distance.
      this.liveBadge.center.set(0.5 - (labelWidth / 2 + badgeWidth / 2) / badgeWidth, 0.5);
      this.liveBadge.position.y = 0.45 * Math.max(size, 0.3) + 0.2;
      this.liveBadge.renderOrder = 10;
      this.liveBadge.visible = false;
      this.group.add(this.liveBadge);
      this.own.add(material);
      this.own.add(badge.texture);
    } else {
      this.liveBadge = null;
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

/** Each of the three beams of a prism carries this share of the light (opacity). */
const PRISM_SHARE = 0.7;

const scratchAim: Aim = { panDeg: 0, tiltDeg: 0 };
const scratchDir = new Float64Array(3);

function at(g: BufferGeometry, x: number, y: number, z: number): BufferGeometry {
  g.translate(x, y, z);
  return g;
}

function setGoboUniforms(
  u: LightUniforms,
  texture: Texture | null,
  rotationRad: number,
  spinRadPerSec: number,
): void {
  u.uGobo.value = texture;
  u.uHasGobo.value = texture ? 1 : 0;
  u.uGoboRot.value = rotationRad;
  u.uGoboSpin.value = spinRadPerSec;
}

/** Put a floor spot where a beam of direction (dirX, dirY, dirZ) meets the floor. */
function placeSpot(
  spot: Mesh,
  fixture: VizFixture,
  lens: number,
  hit: number,
  dirX: number,
  dirY: number,
  dirZ: number,
  angleDeg: number,
): void {
  const total = lens + hit;
  const ellipse = spotEllipse(hit, angleDeg, dirZ);
  spot.position.set(fixture.position.x + dirX * total, 0.012, -(fixture.position.y + dirY * total));
  // Local +x of the spot plane follows the beam's horizontal direction (three.js axes).
  spot.rotation.set(0, Math.atan2(dirY, dirX), 0);
  spot.scale.set(ellipse.major, 1, ellipse.minor);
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
  #liveHeld: ReadonlySet<string> = new Set();
  #beamGeometry: BufferGeometry;
  #timeSec = 0;
  readonly #shared = createSharedUniforms();
  readonly #gobos: GoboTextureCache;
  #goboUrl: (profileId: string, name: string) => string = (_profileId, name) => name;

  constructor(options: { loadGobo?: GoboLoader } = {}) {
    this.#gobos = new GoboTextureCache(options.loadGobo, () => this.#goboLoaded());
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
      const node = new FixtureNode(fixture, this.#parts, this.#resources, this.#shared);
      node.target.angleDeg = node.current.angleDeg = beamAngleDeg(fixture.beamRangeDeg, null);
      for (const item of node.own) this.#resources.track(item);
      this.#nodes.set(fixture.id, node);
      this.#rig.add(node.group);
      this.#spots.add(node.spot);
      node.beam.geometry = this.#beamGeometry;
      if (node.label) node.label.visible = this.#labels;
      if (node.liveBadge) node.liveBadge.visible = this.#liveHeld.has(fixture.id);
      node.selected = this.#selection.has(fixture.id);
      node.selection.visible = node.selected;
      // A rebuilt fixture keeps what it was showing (and its gobo texture, which the old node
      // releases only after the new one holds it).
      if (previous) this.#applyLook(node, previous);
      if (existing) this.#discard(existing);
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

  /** Mark the fixtures Live holds values on with a small "L" (shown whether labels are on or not). */
  setLiveHeld(ids: Iterable<string>): void {
    this.#liveHeld = new Set(ids);
    for (const node of this.#nodes.values()) {
      if (node.liveBadge) node.liveBadge.visible = this.#liveHeld.has(node.fixture.id);
    }
    this.#context?.requestRender();
  }

  /** The ids of the fixtures marked as held by Live (for tests). */
  get liveHeld(): ReadonlySet<string> {
    return this.#liveHeld;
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
    this.#shared.uNoise.value = quality === 'high' ? 1 : 0;
    for (const node of this.#nodes.values()) {
      node.beam.geometry = this.#beamGeometry;
      for (const extra of node.extraBeams ?? []) extra.geometry = this.#beamGeometry;
      this.#apply(node, this.#timeSec);
    }
    this.#resources.release(old);
    this.#context?.requestRender();
  }

  // ---- haze and gobos --------------------------------------------------------------------

  /** Haze strength 0..1 the beams are drawn with (0 = clear air). */
  setHaze(level: number): void {
    const value = level > 0 ? Math.min(1, level) : 0;
    if (value === this.#shared.uHaze.value) return;
    this.#shared.uHaze.value = value;
    for (const node of this.#nodes.values()) this.#apply(node, this.#timeSec);
    this.#context?.requestRender();
  }

  get haze(): number {
    return this.#shared.uHaze.value;
  }

  /** How a profile resource (a gobo picture) is fetched: `client.profileResourceUrl`. */
  setGoboUrl(resolve: (profileId: string, name: string) => string): void {
    this.#goboUrl = resolve;
  }

  /** Gobo textures held (diagnostics, leak tests). */
  get goboTextures(): GoboTextureCache {
    return this.#gobos;
  }

  #goboLoaded(): void {
    for (const node of this.#nodes.values()) if (node.goboKey) this.#apply(node, this.#timeSec);
    this.#context?.requestRender();
  }

  /** Hold the texture of `key` for a node and let go of the one it had. */
  #setGobo(node: FixtureNode, key: string | null): void {
    if (key === node.goboKey) return;
    if (key) this.#gobos.acquire(key);
    if (node.goboKey) this.#gobos.release(node.goboKey);
    node.goboKey = key;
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
      node.prism = false;
      node.goboRad = 0;
      node.goboSpin = 0;
      this.#setGobo(node, null);
    } else {
      const on = emits(look);
      target.intensity = on ? look.intensity : 0;
      // Color keeps its last value while dark, so a fade-out does not drift to white.
      if (on) {
        target.r = srgbOf(look.hex, 1);
        target.g = srgbOf(look.hex, 3);
        target.b = srgbOf(look.hex, 5);
      }
      resolveAim(scratchAim, fixture.aim, fixture.ranges, look.pan, look.tilt);
      target.panDeg = scratchAim.panDeg;
      target.tiltDeg = scratchAim.tiltDeg;
      target.angleDeg = beamAngleDeg(fixture.beamRangeDeg, look.zoom);
      target.iris = look.iris;
      node.strobeHz = on ? look.strobeHz : 0;
      node.prism = look.prism;
      const gobo = look.gobo;
      this.#setGobo(node, goboKeyOf(fixture, gobo, this.#goboUrl));
      node.goboRad = gobo ? gobo.rotationDeg * RAD : 0;
      node.goboSpin = gobo ? gobo.spinHz * Math.PI * 2 : 0;
    }
    if (!node.initialised) {
      // The first real look is shown as it is, not eased in from the pose of an idle fixture.
      Object.assign(node.current, target);
      node.initialised = true;
      this.#apply(node, this.#timeSec);
    } else if (node.current.intensity < EPS_LIGHT && target.intensity > 0) {
      // Coming up from dark: show the right color at once, and fade the level in.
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
    this.#shared.uTime.value = frame.timeSec;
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

  /** Whether something animates on its own (haze drift, a spinning gobo): 20 fps is enough. */
  ambient(): boolean {
    if (!this.#beams) return false;
    const drift = this.#shared.uHaze.value > 0 && this.#shared.uNoise.value > 0;
    for (const node of this.#nodes.values()) {
      if (node.visible && (drift || node.goboSpin !== 0)) return true;
    }
    return false;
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
    const haze = this.#shared.uHaze.value;
    const angleDeg = irisAngle(c.angleDeg, c.iris);
    const prism = showBeam && node.prism;
    const share = prism ? PRISM_SHARE : 1;

    // Direction in venue axes (pan/tilt on top of the fixture rotation) for the length and spot.
    beamDirection(scratchDir, fixture.matrix, aimed ? c.panDeg : 0, aimed ? c.tiltDeg : 0);
    const dirX = scratchDir[0] as number;
    const dirY = scratchDir[1] as number;
    const dirZ = scratchDir[2] as number;
    const lens = node.lens;
    const originZ = fixture.position.z + dirZ * lens;
    const hit = floorDistance(originZ, dirZ);
    const length = Math.min(hit ?? MAX_BEAM_LENGTH_M, MAX_BEAM_LENGTH_M);
    const radius = length * Math.tan((angleDeg * RAD) / 2);
    const opacity = beamOpacity(c.intensity * gain, angleDeg) * share;

    node.beam.visible = showBeam;
    node.visible = showBeam;
    // The gobo's mask, once loaded; the beam and the spot both read it.
    const goboTexture = node.goboKey ? this.#gobos.texture(node.goboKey) : null;
    const beamUniforms = lightUniforms(beamMaterial);
    const spotUniforms = lightUniforms(spotMaterial);
    setGoboUniforms(beamUniforms, goboTexture, node.goboRad, node.goboSpin);
    setGoboUniforms(spotUniforms, goboTexture, node.goboRad, node.goboSpin);
    if (showBeam) {
      node.beam.scale.set(radius, length, radius);
      beamUniforms.uColor.value.set(c.r, c.g, c.b);
      beamUniforms.uOpacity.value = opacity;
    }

    const spotVisible = showBeam && hit !== null && lens + hit <= MAX_BEAM_LENGTH_M;
    node.spot.visible = spotVisible;
    if (spotVisible && hit !== null) {
      placeSpot(node.spot, fixture, lens, hit, dirX, dirY, dirZ, angleDeg);
      spotUniforms.uColor.value.set(c.r, c.g, c.b);
      spotUniforms.uOpacity.value = spotOpacity(c.intensity * gain, angleDeg) * share;
    }

    if (prism || node.extraBeams) this.#applyPrism(node, prism, angleDeg, lens);

    // Lens glow, a little bigger and brighter in haze (the light scatters around the lens).
    const glow = this.#quality === 'high' && lit ? glowStrength(c.intensity) : 0;
    node.glow.visible = glow > 0;
    if (glow > 0) {
      const size = Math.max(0.25, fixture.sizeM * 1.2) * (0.6 + 0.8 * glow) * (1 + 0.5 * haze);
      node.glow.scale.set(size, size, 1);
      node.glowMaterial.color.setRGB(c.r, c.g, c.b, SRGBColorSpace);
      node.glowMaterial.opacity = Math.min(1, 0.3 + 0.7 * glow + 0.15 * haze) * gain;
    }
  }

  /**
   * The outer two beams of a prism: the same cone, turned sideways by the spread about the
   * head's own axis, each with its floor spot. They share the beam and spot materials of the
   * node, so color, gobo and haze need nothing more. Created the first time a prism shows.
   */
  #applyPrism(node: FixtureNode, on: boolean, angleDeg: number, lens: number): void {
    if (!node.extraBeams && on) {
      node.extraBeams = [];
      node.extraSpots = [];
      for (let i = 0; i < 2; i++) {
        const beam = new Mesh(this.#beamGeometry, node.beamMaterial);
        beam.position.y = -node.lens;
        beam.frustumCulled = false;
        beam.renderOrder = 2;
        node.anchor.add(beam);
        node.extraBeams.push(beam);
        const spot = new Mesh(this.#parts.spot, node.spotMaterial);
        spot.frustumCulled = false;
        spot.renderOrder = 1;
        this.#spots.add(spot);
        node.extraSpots?.push(spot);
      }
    }
    const beams = node.extraBeams;
    const spots = node.extraSpots;
    if (!beams || !spots) return;
    const spread = prismSpreadDeg(angleDeg) * RAD;
    if (on) {
      beams[0]?.rotation.set(0, 0, spread);
      beams[1]?.rotation.set(0, 0, -spread);
      node.group.updateMatrixWorld(true);
    }
    const { fixture } = node;
    for (let i = 0; i < beams.length; i++) {
      const beam = beams[i] as Mesh;
      const spot = spots[i] as Mesh;
      beam.visible = on;
      spot.visible = false;
      if (!on) continue;
      // The beam's world axis (the -Y column of its matrix), as venue axes.
      const e = beam.matrixWorld.elements;
      const norm = Math.hypot(e[4], e[5], e[6]) || 1;
      const dirX = -e[4] / norm;
      const dirY = e[6] / norm;
      const dirZ = -e[5] / norm;
      const hit = floorDistance(fixture.position.z + dirZ * lens, dirZ);
      const length = Math.min(hit ?? MAX_BEAM_LENGTH_M, MAX_BEAM_LENGTH_M);
      const radius = length * Math.tan((angleDeg * RAD) / 2);
      beam.scale.set(radius, length, radius);
      if (hit !== null && lens + hit <= MAX_BEAM_LENGTH_M) {
        spot.visible = true;
        placeSpot(spot, fixture, lens, hit, dirX, dirY, dirZ, angleDeg);
      }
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
        beamAngleDeg: round(irisAngle(node.current.angleDeg, node.current.iris), 100),
        iris: round(node.current.iris),
        strobeHz: node.strobeHz,
        gobo: node.goboKey,
        goboLoaded: node.goboKey ? this.#gobos.texture(node.goboKey) !== null : false,
        goboRotationDeg: round((node.goboRad / RAD) % 360, 10),
        prism: node.prism && node.visible,
        visible: node.visible,
        selected: node.selected,
        liveHeld: this.#liveHeld.has(node.fixture.id),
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
    this.#discard(node);
  }

  /** Take a node out of the scene and release what it holds (its gobo texture, its GPU items). */
  #discard(node: FixtureNode): void {
    this.#active.delete(node);
    node.group.removeFromParent();
    node.spot.removeFromParent();
    for (const spot of node.extraSpots ?? []) spot.removeFromParent();
    this.#setGobo(node, null);
    node.dispose();
  }

  dispose(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    for (const id of [...this.#nodes.keys()]) this.#remove(id);
    this.#rig.removeFromParent();
    this.#spots.removeFromParent();
    this.#gobos.dispose();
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
    a.shutterClosed === b.shutterClosed &&
    a.prism === b.prism &&
    a.iris === b.iris &&
    a.gobo?.wheelId === b.gobo?.wheelId &&
    a.gobo?.slotIndex === b.gobo?.slotIndex &&
    a.gobo?.rotationDeg === b.gobo?.rotationDeg &&
    a.gobo?.spinHz === b.gobo?.spinHz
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
  c.iris = ease(c.iris, t.iris, kMove, EPS_LIGHT);
  return settled;
}
