import { BeaconError } from '@beacon/core';

// glTF 2.0 / GLB handling for the room model: validation of an upload and merging of the
// several GLB files of an MVR scene into one.

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

type Json = Record<string, unknown>;

export interface ParsedGltf {
  format: 'glb' | 'gltf';
  json: Json;
  /** The GLB binary chunk (buffer 0), if any. */
  bin?: Uint8Array;
}

const isRecord = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function invalid(message: string): never {
  throw BeaconError.validation(message);
}

/**
 * Validate and parse a room model upload: a GLB (binary) or a glTF JSON file whose buffers and
 * images are embedded (`data:` URIs). Rejects other content, unsupported versions and any
 * reference to an external file or URL (the model must be self-contained; the server never
 * fetches anything on its own).
 */
export function parseGltf(bytes: Uint8Array): ParsedGltf {
  if (bytes.length < 12) invalid('Not a glTF/GLB file: too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let parsed: ParsedGltf;
  if (view.getUint32(0, true) === GLB_MAGIC) {
    parsed = parseGlb(bytes, view);
  } else {
    parsed = parseGltfJson(bytes);
  }
  checkSelfContained(parsed);
  return parsed;
}

function parseGlb(bytes: Uint8Array, view: DataView): ParsedGltf {
  if (view.getUint32(4, true) !== 2) invalid('Unsupported GLB version (only glTF 2.0)');
  const total = view.getUint32(8, true);
  if (total > bytes.length) invalid('The GLB file is truncated');
  let offset = 12;
  let json: Json | undefined;
  let bin: Uint8Array | undefined;
  while (offset + 8 <= total) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > total) invalid('A GLB chunk runs past the end of the file');
    if (type === CHUNK_JSON && json === undefined) {
      json = decodeJson(bytes.subarray(start, start + length));
    } else if (type === CHUNK_BIN && bin === undefined) {
      bin = bytes.subarray(start, start + length);
    }
    offset = start + length + ((4 - (length % 4)) % 4);
  }
  if (!json) invalid('The GLB file has no JSON chunk');
  checkAsset(json);
  return bin ? { format: 'glb', json, bin } : { format: 'glb', json };
}

function parseGltfJson(bytes: Uint8Array): ParsedGltf {
  let first = 0;
  while (
    first < bytes.length &&
    [0x20, 0x09, 0x0a, 0x0d, 0xef, 0xbb, 0xbf].includes(bytes[first] as number)
  ) {
    first++;
  }
  if (bytes[first] !== 0x7b) invalid('Not a glTF/GLB file: expected a GLB header or glTF JSON');
  const json = decodeJson(bytes);
  checkAsset(json);
  return { format: 'gltf', json };
}

function decodeJson(bytes: Uint8Array): Json {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8').decode(bytes));
  } catch {
    invalid('The glTF JSON is not valid');
  }
  if (!isRecord(value)) invalid('The glTF JSON is not an object');
  return value;
}

function checkAsset(json: Json): void {
  const asset = json['asset'];
  const version = isRecord(asset) ? asset['version'] : undefined;
  if (typeof version !== 'string' || !version.startsWith('2')) {
    invalid('Not a glTF 2.0 file (asset.version must be "2.x")');
  }
}

function checkSelfContained(parsed: ParsedGltf): void {
  const { json } = parsed;
  const check = (kind: 'buffer' | 'image', items: unknown[]): void => {
    items.forEach((item, i) => {
      const uri = isRecord(item) ? item['uri'] : undefined;
      if (uri === undefined) return;
      if (typeof uri !== 'string' || !/^data:/i.test(uri)) {
        invalid(
          `The model refers to an external file (${kind} ${i}). Export it as a single .glb, or embed the ${kind}s in the .gltf.`,
        );
      }
    });
  };
  check('buffer', asArray(json['buffers']));
  check('image', asArray(json['images']));
  if (parsed.format === 'gltf') {
    const buffers = asArray(json['buffers']);
    if (buffers.length > 0 && buffers.some((b) => !isRecord(b) || b['uri'] === undefined)) {
      invalid('A .gltf file must embed its buffers as data: URIs (or be a .glb)');
    }
  }
  if (asArray(json['nodes']).length === 0 && asArray(json['meshes']).length === 0) {
    invalid('The model has no nodes or meshes');
  }
}

// ---- merging -----------------------------------------------------------------------------

/** A GLB to place: `matrix` is column-major and maps the file's own (y-up) space into the merged one. */
export interface GlbPlacement {
  glb: Uint8Array;
  name: string;
  matrix: number[];
}

/** Most nodes a merged model may have (instances multiply a file's nodes). */
export const MAX_MERGED_NODES = 100_000;

const pad = (n: number, to: number): number => (to - (n % to)) % to;

function decodeDataUri(uri: string): Uint8Array {
  const comma = uri.indexOf(',');
  if (comma < 0 || !/;base64$/i.test(uri.slice(0, comma))) {
    invalid('A buffer data: URI must be base64 encoded');
  }
  return new Uint8Array(Buffer.from(uri.slice(comma + 1), 'base64'));
}

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

interface Merged {
  bufferViews: Json[];
  accessors: Json[];
  meshes: Json[];
  materials: Json[];
  textures: Json[];
  images: Json[];
  samplers: Json[];
  nodes: Json[];
  extensionsUsed: Set<string>;
  extensionsRequired: Set<string>;
  chunks: Uint8Array[];
  binLength: number;
}

/** Shift every `...Texture.index` inside a material (including extensions) by `base`. */
function shiftTextureRefs(value: unknown, base: number): unknown {
  if (Array.isArray(value)) return value.map((v) => shiftTextureRefs(v, base));
  if (!isRecord(value)) return value;
  const out: Json = {};
  for (const [key, v] of Object.entries(value)) {
    if (/Texture$/.test(key) && isRecord(v) && num(v['index']) !== undefined) {
      out[key] = { ...(shiftTextureRefs(v, base) as Json), index: (v['index'] as number) + base };
    } else {
      out[key] = shiftTextureRefs(v, base);
    }
  }
  return out;
}

/**
 * Merge several GLB files, each placed with its own matrix, into one GLB (y-up, meters, as
 * glTF defines it). A file used by several placements is stored once and its nodes are
 * instanced. Animations, skins, cameras and lights are dropped. Throws a validation error for
 * input that cannot be merged (not a GLB, external references).
 */
export function mergeGlb(placements: readonly GlbPlacement[]): {
  glb: Uint8Array;
  nodes: number;
  dropped: string[];
} {
  const merged: Merged = {
    bufferViews: [],
    accessors: [],
    meshes: [],
    materials: [],
    textures: [],
    images: [],
    samplers: [],
    nodes: [],
    extensionsUsed: new Set(),
    extensionsRequired: new Set(),
    chunks: [],
    binLength: 0,
  };
  const dropped = new Set<string>();
  const rootNodes: number[] = [];

  // One entry per distinct file: where its arrays start in the merged document.
  interface Source {
    json: Json;
    nodeRoots: number[];
    /** Where this file's meshes start in the merged mesh list. */
    meshBase: number;
  }
  const sources = new Map<Uint8Array, Source>();

  const addSource = (glb: Uint8Array): Source => {
    const known = sources.get(glb);
    if (known) return known;
    const parsed = parseGltf(glb);
    const json = parsed.json;
    // Buffers: concatenate, remembering each buffer's offset in the merged binary.
    const bufferOffsets: number[] = [];
    asArray(json['buffers']).forEach((buffer, i) => {
      let data: Uint8Array | undefined;
      const uri = isRecord(buffer) ? buffer['uri'] : undefined;
      if (typeof uri === 'string') data = decodeDataUri(uri);
      else if (i === 0 && parsed.bin) data = parsed.bin;
      if (!data) invalid('The model has a buffer without data');
      bufferOffsets.push(merged.binLength);
      merged.chunks.push(data);
      const padding = pad(data.length, 8);
      if (padding > 0) merged.chunks.push(new Uint8Array(padding));
      merged.binLength += data.length + padding;
    });
    const base = {
      bufferView: merged.bufferViews.length,
      accessor: merged.accessors.length,
      mesh: merged.meshes.length,
      material: merged.materials.length,
      texture: merged.textures.length,
      image: merged.images.length,
      sampler: merged.samplers.length,
    };

    for (const raw of asArray(json['bufferViews'])) {
      const view = { ...(isRecord(raw) ? raw : {}) };
      const buffer = num(view['buffer']) ?? 0;
      view['buffer'] = 0;
      view['byteOffset'] = (num(view['byteOffset']) ?? 0) + (bufferOffsets[buffer] ?? 0);
      const ext = view['extensions'];
      if (isRecord(ext) && isRecord(ext['EXT_meshopt_compression'])) {
        const m = ext['EXT_meshopt_compression'];
        view['extensions'] = {
          ...ext,
          EXT_meshopt_compression: {
            ...m,
            buffer: 0,
            byteOffset: (num(m['byteOffset']) ?? 0) + (bufferOffsets[num(m['buffer']) ?? 0] ?? 0),
          },
        };
      }
      merged.bufferViews.push(view);
    }
    for (const raw of asArray(json['accessors'])) {
      const acc = { ...(isRecord(raw) ? raw : {}) };
      if (num(acc['bufferView']) !== undefined)
        acc['bufferView'] = (acc['bufferView'] as number) + base.bufferView;
      const sparse = acc['sparse'];
      if (isRecord(sparse)) {
        const shift = (part: unknown): unknown =>
          isRecord(part)
            ? { ...part, bufferView: (num(part['bufferView']) ?? 0) + base.bufferView }
            : part;
        acc['sparse'] = {
          ...sparse,
          indices: shift(sparse['indices']),
          values: shift(sparse['values']),
        };
      }
      merged.accessors.push(acc);
    }
    for (const raw of asArray(json['samplers'])) merged.samplers.push(isRecord(raw) ? raw : {});
    for (const raw of asArray(json['images'])) {
      const img = { ...(isRecord(raw) ? raw : {}) };
      if (num(img['bufferView']) !== undefined)
        img['bufferView'] = (img['bufferView'] as number) + base.bufferView;
      merged.images.push(img);
    }
    for (const raw of asArray(json['textures'])) {
      const tex = { ...(isRecord(raw) ? raw : {}) };
      if (num(tex['source']) !== undefined) tex['source'] = (tex['source'] as number) + base.image;
      if (num(tex['sampler']) !== undefined)
        tex['sampler'] = (tex['sampler'] as number) + base.sampler;
      const ext = tex['extensions'];
      if (isRecord(ext)) {
        const out: Json = {};
        for (const [name, value] of Object.entries(ext)) {
          out[name] =
            isRecord(value) && num(value['source']) !== undefined
              ? { ...value, source: (value['source'] as number) + base.image }
              : value;
        }
        tex['extensions'] = out;
      }
      merged.textures.push(tex);
    }
    for (const raw of asArray(json['materials'])) {
      merged.materials.push(shiftTextureRefs(isRecord(raw) ? raw : {}, base.texture) as Json);
    }
    for (const raw of asArray(json['meshes'])) {
      const mesh = { ...(isRecord(raw) ? raw : {}) };
      mesh['primitives'] = asArray(mesh['primitives']).map((p) => {
        const prim = { ...(isRecord(p) ? p : {}) };
        const shiftAttrs = (attrs: unknown): unknown =>
          isRecord(attrs)
            ? Object.fromEntries(
                Object.entries(attrs).map(([k, v]) => [
                  k,
                  typeof v === 'number' ? v + base.accessor : v,
                ]),
              )
            : attrs;
        if (prim['attributes'] !== undefined) prim['attributes'] = shiftAttrs(prim['attributes']);
        if (num(prim['indices']) !== undefined)
          prim['indices'] = (prim['indices'] as number) + base.accessor;
        if (num(prim['material']) !== undefined)
          prim['material'] = (prim['material'] as number) + base.material;
        if (Array.isArray(prim['targets'])) prim['targets'] = prim['targets'].map(shiftAttrs);
        const ext = prim['extensions'];
        if (isRecord(ext) && isRecord(ext['KHR_draco_mesh_compression'])) {
          const d = ext['KHR_draco_mesh_compression'];
          prim['extensions'] = {
            ...ext,
            KHR_draco_mesh_compression: {
              ...d,
              bufferView: (num(d['bufferView']) ?? 0) + base.bufferView,
              attributes: shiftAttrs(d['attributes']),
            },
          };
        }
        return prim;
      });
      merged.meshes.push(mesh);
    }
    // Nodes are copied per placement (a node has one parent); remember the file's own nodes.
    const used = asArray(json['extensionsUsed']).filter((e): e is string => typeof e === 'string');
    const required = asArray(json['extensionsRequired']).filter(
      (e): e is string => typeof e === 'string',
    );
    used.forEach((e) => merged.extensionsUsed.add(e));
    required.forEach((e) => merged.extensionsRequired.add(e));
    if (asArray(json['animations']).length > 0) dropped.add('animations');
    if (asArray(json['skins']).length > 0) dropped.add('skins');
    if (asArray(json['cameras']).length > 0) dropped.add('cameras');

    const scenes = asArray(json['scenes']);
    const sceneIndex = num(json['scene']) ?? 0;
    const scene = scenes[sceneIndex];
    let roots = isRecord(scene)
      ? asArray(scene['nodes']).filter((n): n is number => typeof n === 'number')
      : [];
    if (roots.length === 0 && scenes.length === 0) {
      // No scene: every node that is nobody's child is a root.
      const nodes = asArray(json['nodes']);
      const childSet = new Set<number>();
      for (const n of nodes)
        if (isRecord(n))
          asArray(n['children']).forEach((c) => typeof c === 'number' && childSet.add(c));
      roots = nodes.map((_, i) => i).filter((i) => !childSet.has(i));
    }
    const source: Source = { json, nodeRoots: roots, meshBase: base.mesh };
    sources.set(glb, source);
    return source;
  };

  for (const placement of placements) {
    const source = addSource(placement.glb);
    const meshBase = source.meshBase;
    const nodesJson = asArray(source.json['nodes']);
    const cloneNode = (index: number, depth: number): number => {
      if (depth > 64) invalid('The model nests nodes too deeply');
      if (merged.nodes.length >= MAX_MERGED_NODES) {
        invalid(`The scene would have more than ${MAX_MERGED_NODES} nodes`);
      }
      const raw = nodesJson[index];
      const node = { ...(isRecord(raw) ? raw : {}) };
      delete node['camera'];
      delete node['skin'];
      delete node['extensions'];
      delete node['weights'];
      if (num(node['mesh']) !== undefined) node['mesh'] = (node['mesh'] as number) + meshBase;
      const slot = merged.nodes.length;
      merged.nodes.push(node);
      const kids = asArray(node['children']).filter((c): c is number => typeof c === 'number');
      if (kids.length > 0) node['children'] = kids.map((c) => cloneNode(c, depth + 1));
      else delete node['children'];
      return slot;
    };
    const children = source.nodeRoots.map((r) => cloneNode(r, 0));
    const wrapper: Json = { name: placement.name.slice(0, 200), children };
    const identity = placement.matrix.every((n, i) => n === (i % 5 === 0 ? 1 : 0));
    if (!identity) wrapper['matrix'] = placement.matrix.map((n) => (Math.abs(n) < 1e-12 ? 0 : n));
    rootNodes.push(merged.nodes.length);
    merged.nodes.push(wrapper);
  }

  const doc: Json = {
    asset: { version: '2.0', generator: 'Beacon MVR import' },
    scene: 0,
    scenes: [{ nodes: rootNodes }],
    nodes: merged.nodes,
  };
  const putList = (key: string, list: Json[]): void => {
    if (list.length > 0) doc[key] = list;
  };
  putList('meshes', merged.meshes);
  putList('materials', merged.materials);
  putList('textures', merged.textures);
  putList('images', merged.images);
  putList('samplers', merged.samplers);
  putList('accessors', merged.accessors);
  putList('bufferViews', merged.bufferViews);
  if (merged.binLength > 0) doc['buffers'] = [{ byteLength: merged.binLength }];
  if (merged.extensionsUsed.size > 0) doc['extensionsUsed'] = [...merged.extensionsUsed];
  if (merged.extensionsRequired.size > 0)
    doc['extensionsRequired'] = [...merged.extensionsRequired];

  return {
    glb: writeGlb(doc, merged.chunks, merged.binLength),
    nodes: merged.nodes.length,
    dropped: [...dropped],
  };
}

function writeGlb(json: Json, chunks: readonly Uint8Array[], binLength: number): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = pad(jsonBytes.length, 4);
  const jsonChunk = jsonBytes.length + jsonPad;
  const binChunk = binLength > 0 ? 8 + binLength + pad(binLength, 4) : 0;
  const total = 12 + 8 + jsonChunk + binChunk;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonChunk, true);
  view.setUint32(16, CHUNK_JSON, true);
  out.set(jsonBytes, 20);
  out.fill(0x20, 20 + jsonBytes.length, 20 + jsonChunk);
  if (binLength > 0) {
    let offset = 20 + jsonChunk;
    view.setUint32(offset, binLength + pad(binLength, 4), true);
    view.setUint32(offset + 4, CHUNK_BIN, true);
    offset += 8;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
  }
  return out;
}
