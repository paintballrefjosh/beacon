import { BeaconError } from '@beacon/core';

export interface PatchRow {
  number: number;
  universe: number;
  address: number;
  type: string;
  name: string;
}

/** Vista's patch export: `number, universe:address, type, name` with no header row. */
export function readPatch(csv: string): PatchRow[] {
  const rows: PatchRow[] = [];
  for (const [index, line] of csv
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .entries()) {
    if (!line.trim()) continue;
    const [number = '', patch = '', type, ...name] = line.split(',').map((cell) => cell.trim());
    const match = /^(\d+):(\d+)$/.exec(patch);
    if (!/^\d+$/.test(number) || !match || !type) {
      throw BeaconError.validation(
        `Line ${index + 1} of the patch export is not "number, universe:address, type, name"`,
      );
    }
    rows.push({
      number: Number(number),
      universe: Number(match[1]),
      address: Number(match[2]),
      type,
      name: name.join(', '),
    });
  }
  if (rows.length === 0) throw BeaconError.validation('The patch export has no fixtures');
  if (new Set(rows.map((row) => row.number)).size !== rows.length) {
    throw BeaconError.validation('The patch export repeats a fixture number');
  }
  return rows;
}
