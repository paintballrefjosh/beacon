import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';

const OTHERS = 0o077;
const STICKY = 0o1000;

/** Take away what other accounts may do with `path`. False when they still can afterwards. */
function closeToOthers(path: string): boolean {
  try {
    const { mode } = statSync(path);
    if ((mode & OTHERS) === 0) return true;
    chmodSync(path, mode & 0o700);
    // Some drives (FAT, some network folders) accept the change and ignore it.
    return (statSync(path).mode & OTHERS) === 0;
  } catch {
    return false;
  }
}

/**
 * Make the data folder and `files` in it readable by the account Beacon runs as only: they hold
 * scrambled PINs, sign-ins and keys. Returns what other accounts can still open. A folder that is
 * clearly not just Beacon's (the home folder, a drive's root, `/tmp`) keeps its permissions; the files in it
 * are closed all the same. Windows has no such modes: there the folder in the user's profile is private.
 */
export function protectDataDir(
  dataDir: string,
  files: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') return [];
  const dir = resolve(dataDir);
  const shared =
    dir === resolve(homedir()) || dir === parse(dir).root || (statSync(dir).mode & STICKY) !== 0;
  if (!shared && closeToOthers(dir)) {
    // The folder is what counts; the files stay private if it is opened up or copied later.
    for (const file of files) closeToOthers(join(dir, file));
    return [];
  }
  return [
    dir,
    ...files
      .map((file) => join(dir, file))
      .filter((path) => existsSync(path) && !closeToOthers(path)),
  ];
}
