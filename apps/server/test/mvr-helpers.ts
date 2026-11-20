import { crc32 } from 'node:zlib';

/** A zip archive with stored (uncompressed) entries; enough for the importers under test. */
export function storedZip(files: Record<string, Uint8Array | string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === 'string' ? Buffer.from(content) : Buffer.from(content);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBytes, end]);
}

/** A valid 1x1 PNG. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** A GLB with one triangle; `nodes` copies of it are placed as root nodes when given. */
export function buildGlb(
  options: { name?: string; externalUri?: string; extra?: object } = {},
): Buffer {
  const positions = Buffer.alloc(36);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((n, i) => positions.writeFloatLE(n, i * 4));
  const json = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: options.name ?? 'Triangle', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
    buffers: [
      options.externalUri ? { uri: options.externalUri, byteLength: 36 } : { byteLength: 36 },
    ],
    ...options.extra,
  };
  return glbOf(json, options.externalUri ? undefined : positions);
}

export function glbOf(json: object, bin?: Buffer): Buffer {
  const jsonBytes = Buffer.from(JSON.stringify(json));
  const jsonPadded = Buffer.concat([
    jsonBytes,
    Buffer.alloc((4 - (jsonBytes.length % 4)) % 4, 0x20),
  ]);
  const binPadded = bin
    ? Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)])
    : undefined;
  const total = 12 + 8 + jsonPadded.length + (binPadded ? 8 + binPadded.length : 0);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const chunk = (type: number, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(data.length, 0);
    head.writeUInt32LE(type, 4);
    return Buffer.concat([head, data]);
  };
  return Buffer.concat([
    header,
    chunk(0x4e4f534a, jsonPadded),
    ...(binPadded ? [chunk(0x004e4942, binPadded)] : []),
  ]);
}

/** glTF JSON with the triangle embedded as a data: URI. */
export function buildGltfJson(overrides: object = {}): Buffer {
  const positions = Buffer.alloc(36);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((n, i) => positions.writeFloatLE(n, i * 4));
  return Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      buffers: [
        {
          byteLength: 36,
          uri: `data:application/octet-stream;base64,${positions.toString('base64')}`,
        },
      ],
      ...overrides,
    }),
  );
}

/** A GDTF with a dimmer, a gobo wheel (one slot with a picture) and two modes. */
export function buildGdtf(
  options: {
    manufacturer?: string;
    model?: string;
    revision?: string;
    typeId?: string;
    images?: Record<string, Uint8Array>;
    media?: string;
  } = {},
): Buffer {
  const manufacturer = options.manufacturer ?? 'Acme';
  const model = options.model ?? 'Gobo Spot';
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<GDTF DataVersion="1.1"><FixtureType Name="${model}" Manufacturer="${manufacturer}" FixtureTypeID="${options.typeId ?? '00000000-0000-0000-0000-0000000000a1'}" Thumbnail="thumb">
  <Wheels><Wheel Name="Gobo1"><Slot Name="Open"/><Slot Name="Rings" MediaFileName="${options.media ?? 'rings'}"/></Wheel></Wheels>
  <DMXModes>
    <DMXMode Name="Standard" Geometry="Body"><DMXChannels>
      <DMXChannel Geometry="Body" Offset="1"><LogicalChannel Attribute="Dimmer"><ChannelFunction Attribute="Dimmer" Name="Dimmer" DMXFrom="0/1"/></LogicalChannel></DMXChannel>
      <DMXChannel Geometry="Body" Offset="2"><LogicalChannel Attribute="Gobo1"><ChannelFunction Attribute="Gobo1" Name="Gobo1" DMXFrom="0/1" Wheel="Gobo1"><ChannelSet Name="Open" DMXFrom="0/1" WheelSlotIndex="1"/><ChannelSet Name="Rings" DMXFrom="10/1" WheelSlotIndex="2"/></ChannelFunction></LogicalChannel></DMXChannel>
    </DMXChannels></DMXMode>
    <DMXMode Name="Extended" Geometry="Body"><DMXChannels>
      <DMXChannel Geometry="Body" Offset="1"><LogicalChannel Attribute="Dimmer"><ChannelFunction Attribute="Dimmer" Name="Dimmer" DMXFrom="0/1"/></LogicalChannel></DMXChannel>
      <DMXChannel Geometry="Body" Offset="2"><LogicalChannel Attribute="Gobo1"><ChannelFunction Attribute="Gobo1" Name="Gobo1" DMXFrom="0/1" Wheel="Gobo1"><ChannelSet Name="Open" DMXFrom="0/1" WheelSlotIndex="1"/></ChannelFunction></LogicalChannel></DMXChannel>
      <DMXChannel Geometry="Body" Offset="10"><LogicalChannel Attribute="Zoom"><ChannelFunction Attribute="Zoom" Name="Zoom" DMXFrom="0/1"/></LogicalChannel></DMXChannel>
    </DMXChannels></DMXMode>
  </DMXModes>
  <Revisions><Revision Text="r" Date="2025-01-0${options.revision ?? '1'}T00:00:00" UserID="0"/></Revisions>
  <Geometries><Geometry Name="Body"/></Geometries>
</FixtureType></GDTF>`;
  return storedZip({
    'description.xml': xml,
    ...(options.images ?? { 'wheels/rings.png': PNG }),
  });
}

const M = (x: number, y: number, z: number, rot = '{1,0,0}{0,1,0}{0,0,1}'): string =>
  `<Matrix>${rot}{${x},${y},${z}}</Matrix>`;
export const rot90z = '{0,1,0}{-1,0,0}{0,0,1}';
export { M as matrixXml };

export interface MvrFixtureSpec {
  uuid: string;
  name: string;
  matrix?: string;
  gdtf?: string;
  mode?: string;
  address?: string;
  fixtureId?: string;
}

export function fixtureXml(f: MvrFixtureSpec): string {
  return `<Fixture uuid="${f.uuid}" name="${f.name}">
    ${f.matrix ?? M(0, 0, 0)}
    ${f.gdtf ? `<GDTFSpec>${f.gdtf}</GDTFSpec>` : ''}
    ${f.mode ? `<GDTFMode>${f.mode}</GDTFMode>` : ''}
    ${f.address ? `<Addresses><Address break="0">${f.address}</Address></Addresses>` : ''}
    ${f.fixtureId ? `<FixtureID>${f.fixtureId}</FixtureID>` : ''}
  </Fixture>`;
}

export function buildMvr(options: {
  /** XML inside the layer's ChildList. */
  children: string;
  files?: Record<string, Uint8Array | string>;
}): Buffer {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<GeneralSceneDescription verMajor="1" verMinor="6">
  <UserData/>
  <Scene><Layers><Layer uuid="layer-1" name="Lighting"><ChildList>${options.children}</ChildList></Layer></Layers></Scene>
</GeneralSceneDescription>`;
  return storedZip({ 'GeneralSceneDescription.xml': xml, ...options.files });
}
