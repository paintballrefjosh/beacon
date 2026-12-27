import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** How many copies made before an upgrade (`openDatabase`) are kept per database file. */
export const UPGRADE_COPIES_KEPT = 3;
const UPGRADE_COPY = /^(.+)\.v\d+\.(\d{4}-\d\d-\d\dT[\d-]+Z)\.sqlite$/;

/** Delete all but the newest copies of each database. Other files are left alone. */
export async function pruneUpgradeCopies(
  dir: string,
  keep: number = UPGRADE_COPIES_KEPT,
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return []; // there are none yet
  }
  const byFile = new Map<string, { name: string; stamp: string }[]>();
  for (const name of names) {
    const [, file, stamp] = UPGRADE_COPY.exec(name) ?? [];
    if (file && stamp) byFile.set(file, [...(byFile.get(file) ?? []), { name, stamp }]);
  }
  const old = [...byFile.values()].flatMap((copies) =>
    copies
      .sort((a, b) => b.stamp.localeCompare(a.stamp))
      .slice(keep)
      .map((copy) => copy.name),
  );
  for (const name of old) await rm(join(dir, name), { force: true });
  return old;
}
