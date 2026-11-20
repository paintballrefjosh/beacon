import { describe, expect, it } from 'vitest';
import { mergeGlb, parseGltf } from '../src/scene/gltf.js';
import { buildGlb, buildGltfJson } from './mvr-helpers.js';

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const moved = (x: number): number[] => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];

type Doc = Record<string, unknown[]> & { buffers?: { byteLength: number }[] };

const withMaterial = (name: string): Uint8Array =>
  buildGlb({
    name,
    extra: {
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      materials: [
        {
          pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
          extensions: { KHR_materials_clearcoat: { clearcoatTexture: { index: 0 } } },
        },
      ],
      textures: [{ source: 0, sampler: 0 }],
      images: [{ uri: 'data:image/png;base64,AAAA' }],
      samplers: [{}],
      animations: [{ channels: [], samplers: [] }],
      extensionsUsed: ['KHR_materials_clearcoat'],
    },
  });

describe('mergeGlb', () => {
  it('shifts accessor, material, texture and image references of later files', () => {
    const a = withMaterial('a');
    const b = withMaterial('b');
    const { glb, dropped } = mergeGlb([
      { glb: a, name: 'A', matrix: IDENTITY },
      { glb: b, name: 'B', matrix: moved(5) },
    ]);
    expect(dropped).toEqual(['animations']);
    const json = parseGltf(glb).json as unknown as Doc & {
      meshes: { primitives: { attributes: { POSITION: number }; material: number }[] }[];
      materials: {
        pbrMetallicRoughness: { baseColorTexture: { index: number } };
        extensions: { KHR_materials_clearcoat: { clearcoatTexture: { index: number } } };
      }[];
      textures: { source: number; sampler: number }[];
      accessors: { bufferView: number }[];
      bufferViews: { byteOffset: number }[];
    };
    expect(json.meshes[1]?.primitives[0]).toMatchObject({
      attributes: { POSITION: 1 },
      material: 1,
    });
    expect(json.materials[1]?.pbrMetallicRoughness.baseColorTexture.index).toBe(1);
    expect(json.materials[1]?.extensions.KHR_materials_clearcoat.clearcoatTexture.index).toBe(1);
    expect(json.textures[1]).toEqual({ source: 1, sampler: 1 });
    expect(json.accessors[1]?.bufferView).toBe(1);
    // The second file's data starts after the first (8-byte aligned).
    expect(json.bufferViews[1]?.byteOffset).toBe(40);
    expect(json.buffers?.[0]?.byteLength).toBe(80);
    expect((json as unknown as { extensionsUsed: string[] }).extensionsUsed).toEqual([
      'KHR_materials_clearcoat',
    ]);
  });

  it('reads glTF JSON with data: buffers and the same file twice shares the data', () => {
    const json = new Uint8Array(buildGltfJson());
    const { glb, nodes } = mergeGlb([
      { glb: json, name: 'one', matrix: IDENTITY },
      { glb: json, name: 'two', matrix: moved(1) },
    ]);
    // Two wrapper nodes and one copy of the mesh node each.
    expect(nodes).toBe(4);
    const merged = parseGltf(glb);
    expect(merged.format).toBe('glb');
    expect((merged.json as unknown as Doc).bufferViews).toHaveLength(1);
    expect((merged.json as unknown as Doc).meshes).toHaveLength(1);
  });

  it('refuses input that is not self-contained', () => {
    expect(() =>
      mergeGlb([
        { glb: new Uint8Array(buildGlb({ externalUri: 'a.bin' })), name: 'x', matrix: IDENTITY },
      ]),
    ).toThrow(/external file/);
  });
});
