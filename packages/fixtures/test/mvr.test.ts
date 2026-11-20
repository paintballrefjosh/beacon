import { matrixToPose } from '@beacon/core';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ImportError, parseMvr, parseMvrAddress } from '../src/index.js';

const M = (o: string, rot = '{1,0,0}{0,1,0}{0,0,1}'): string => `<Matrix>${rot}${o}</Matrix>`;
const ROT90 = '{0,1,0}{-1,0,0}{0,0,1}';

function mvr(scene: string, files: Record<string, Uint8Array> = {}, ver = '1.6'): Uint8Array {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<GeneralSceneDescription verMajor="${ver.split('.')[0]}" verMinor="${ver.split('.')[1]}">
  <UserData/>
  <Scene>${scene}</Scene>
</GeneralSceneDescription>`;
  return zipSync({ 'GeneralSceneDescription.xml': strToU8(xml), ...files });
}

describe('parseMvrAddress', () => {
  it('reads absolute and universe.address forms', () => {
    expect(parseMvrAddress('1', 0).address).toEqual({ break: 0, universe: 1, address: 1 });
    expect(parseMvrAddress('512', 0).address).toEqual({ break: 0, universe: 1, address: 512 });
    expect(parseMvrAddress('513', 0).address).toEqual({ break: 0, universe: 2, address: 1 });
    expect(parseMvrAddress('1030', 1).address).toEqual({ break: 1, universe: 3, address: 6 });
    expect(parseMvrAddress('3.17', 0).address).toEqual({ break: 0, universe: 3, address: 17 });
  });

  it('treats 0 and empty as unpatched and reports nonsense', () => {
    expect(parseMvrAddress('0', 0).address).toBeNull();
    expect(parseMvrAddress(' ', 0).address).toBeNull();
    const zero = parseMvrAddress('0.5', 0);
    expect(zero.address).toBeNull();
    expect(zero.warning).toEqual(expect.any(String));
    expect(parseMvrAddress('2.600', 0).address).toBeNull();
    expect(parseMvrAddress('abc', 0).warning).toMatch(/not a number/);
  });
});

describe('parseMvr', () => {
  it('reads fixtures with address, mode, id and matrix', () => {
    const doc = parseMvr(
      mvr(`<Layers><Layer uuid="L1" name="Lighting"><ChildList>
        <Fixture uuid="F1" name="Wash 1">
          ${M('{1500,-2000,6000}')}
          <GDTFSpec>Acme@Wash.gdtf</GDTFSpec><GDTFMode>Standard</GDTFMode>
          <Addresses><Address break="0">514</Address><Address break="1">2.1</Address></Addresses>
          <FixtureID>101</FixtureID><UnitNumber>7</UnitNumber>
        </Fixture>
        <Fixture uuid="F2" name="Spot"><GDTFSpec>x</GDTFSpec><FixtureIDNumeric>205</FixtureIDNumeric><FixtureID>B5</FixtureID></Fixture>
        <Fixture uuid="F3" name="Unit only"><UnitNumber>9</UnitNumber></Fixture>
      </ChildList></Layer></Layers>`),
    );
    expect(doc.version).toBe('1.6');
    expect(doc.fixtures).toHaveLength(3);
    const [a, b, c] = doc.fixtures;
    expect(a).toMatchObject({
      uuid: 'F1',
      name: 'Wash 1',
      layer: 'Lighting',
      gdtfSpec: 'Acme@Wash.gdtf',
      gdtfMode: 'Standard',
      fixtureId: '101',
      number: 101,
      addresses: [
        { break: 0, universe: 2, address: 2 },
        { break: 1, universe: 2, address: 1 },
      ],
    });
    expect(a?.matrix.o).toEqual({ x: 1500, y: -2000, z: 6000 });
    expect(b?.number).toBe(205);
    expect(b?.addresses).toEqual([]);
    expect(c?.number).toBe(9);
  });

  it('composes the matrices of nested groups and trusses (units stay millimeters)', () => {
    const doc = parseMvr(
      mvr(`<Layers><Layer uuid="L" name="Rig"><ChildList>
        <GroupObject uuid="G1" name="Front">${M('{1000,0,0}', ROT90)}<ChildList>
          <Truss uuid="T1" name="Truss">${M('{0,0,5000}')}<ChildList>
            <Fixture uuid="F1" name="On truss">${M('{500,0,-300}')}<GDTFSpec>a</GDTFSpec></Fixture>
          </ChildList></Truss>
          <Fixture uuid="F2" name="In group">${M('{0,250,0}')}<GDTFSpec>a</GDTFSpec></Fixture>
        </ChildList></GroupObject>
      </ChildList></Layer></Layers>`),
    );
    const byName = Object.fromEntries(doc.fixtures.map((f) => [f.name, f]));
    // Group: turned 90 degrees about z and moved 1 m along x. The truss sits 5 m up.
    // The fixture is 0.5 m along the truss x axis, which points to +y in the world.
    expect(byName['On truss']?.matrix.o).toEqual({ x: 1000, y: 500, z: 4700 });
    expect(matrixToPose(byName['On truss']!.matrix).rotation.z).toBe(90);
    // 250 mm along the group's y axis, which points to -x.
    expect(byName['In group']?.matrix.o).toEqual({ x: 750, y: 0, z: 0 });
  });

  it('collects geometry from scene objects, trusses and symbols', () => {
    const doc = parseMvr(
      mvr(
        `<AUXData><Symdef uuid="S1" name="Chair"><ChildList><Geometry3D fileName="chair.glb"/></ChildList></Symdef></AUXData>
         <Layers><Layer uuid="L" name="Set"><ChildList>
          <SceneObject uuid="O1" name="Stage"><Geometries><Geometry3D fileName="stage.3ds"/></Geometries>${M('{0,2000,0}')}</SceneObject>
          <SceneObject uuid="O2" name="Chairs"><Geometries><Symbol uuid="X" symdef="S1">${M('{1000,0,0}')}</Symbol></Geometries>${M('{0,0,100}')}</SceneObject>
         </ChildList></Layer></Layers>`,
        {
          'stage.3ds': new Uint8Array(10),
          'chair.glb': new Uint8Array(20),
        },
      ),
    );
    expect(doc.geometries.map((g) => [g.name, g.file, g.matrix.o])).toEqual([
      ['Stage', 'stage.3ds', { x: 0, y: 2000, z: 0 }],
      ['Chairs', 'chair.glb', { x: 1000, y: 0, z: 100 }],
    ]);
    expect(doc.files.map((f) => f.name).sort()).toEqual([
      'GeneralSceneDescription.xml',
      'chair.glb',
      'stage.3ds',
    ]);
    expect(doc.read('chair.glb')).toHaveLength(20);
    expect(doc.read('nope')).toBeUndefined();
  });

  it('resolves GDTF names exactly, case-insensitively and with the extension added', () => {
    const doc = parseMvr(mvr('<Layers/>', { 'Robe@Robin 600@v1.gdtf': new Uint8Array(4) }));
    expect(doc.resolveFile('Robe@Robin 600@v1.gdtf')).toBe('Robe@Robin 600@v1.gdtf');
    expect(doc.resolveFile('robe@robin 600@V1')).toBe('Robe@Robin 600@v1.gdtf');
    expect(doc.resolveFile('missing')).toBeUndefined();
  });

  it('warns about an unreadable matrix instead of failing', () => {
    const doc = parseMvr(
      mvr(`<Layers><Layer uuid="L" name="x"><ChildList>
        <Fixture uuid="F" name="Bad"><Matrix>nonsense</Matrix><GDTFSpec>a</GDTFSpec></Fixture>
      </ChildList></Layer></Layers>`),
    );
    expect(doc.fixtures[0]?.matrix.o).toEqual({ x: 0, y: 0, z: 0 });
    expect(doc.warnings.join(' ')).toMatch(/unreadable Matrix/);
  });

  it('rejects files that are not an MVR', () => {
    expect(() => parseMvr(strToU8('not a zip'))).toThrow(ImportError);
    expect(() => parseMvr(zipSync({ 'other.txt': strToU8('x') }))).toThrow(
      /no GeneralSceneDescription/,
    );
    expect(() => parseMvr(zipSync({ 'GeneralSceneDescription.xml': strToU8('<Other/>') }))).toThrow(
      ImportError,
    );
  });
});
