import { readCuelists, readPresetNames } from './cues.js';
import type { VistaCuelist } from './cues.js';
import { readShow } from './show-file.js';
import type { Point, VistaGroup } from './show-file.js';

/** Everything the import takes from a `.v3s` file, read once (in the import worker). */
export interface ParsedVistaShow {
  fixtureNumbers: number[];
  positions: Map<number, Point>;
  groups: VistaGroup[];
  cuelists: VistaCuelist[];
  presetNames: Map<string, string>;
}

export function parseVistaShow(bytes: Uint8Array): ParsedVistaShow {
  const show = readShow(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return {
    fixtureNumbers: show.fixtureNumbers,
    positions: show.positions,
    groups: show.groups,
    cuelists: readCuelists(show.data, show.fixtures).filter((list) => list.cues.length > 0),
    presetNames: readPresetNames(show.data),
  };
}
