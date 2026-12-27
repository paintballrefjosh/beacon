import { access, constants, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type { BackupInfo, BackupProblem } from '@beacon/core';
import { z } from 'zod';

/** Format of a backup folder; bump when its layout changes. */
export const BACKUP_FORMAT = 1;
/** Written last inside a backup; a folder without it is not a (complete) backup. */
export const MANIFEST_FILE = 'backup.json';
/** The copy of the data folder inside a backup. */
export const DATA_DIR = 'data';
/** One `.beaconshow` per show inside a backup, for File > Import. */
export const SHOWS_DIR = 'Shows';
/** Explains restoring, and shows that the drive with the backups is really there. */
export const README_FILE = 'How to restore Beacon.txt';
export const PARTIAL = '.partial';

export const manifestSchema = z.object({
  format: z.number().int(),
  serverId: z.string(),
  createdAt: z.string(),
  version: z.string(),
  bytes: z.number().int().nonnegative(),
  shows: z.array(z.string()),
});
export type BackupManifest = z.infer<typeof manifestSchema>;

export class BackupError extends Error {
  constructor(
    readonly problem: BackupProblem,
    message: string,
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

/** A file system error as a problem the UI can explain. */
export function toBackupError(error: unknown): BackupError {
  if (error instanceof BackupError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  const problem: BackupProblem =
    code === 'ENOSPC' || code === 'EDQUOT' || code === 'SQLITE_FULL'
      ? 'full'
      : code === 'EACCES' || code === 'EPERM' || code === 'EROFS'
        ? 'notWritable'
        : code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENODEV'
          ? 'missing'
          : 'other';
  return new BackupError(problem, message);
}

/** A network folder that went away can keep a call waiting for ever. */
export async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new BackupError('timeout', 'The backup folder did not answer in time')),
      ms,
    );
    timer.unref();
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

/** Throws a {@link BackupError} unless backups can go to `folder`. It is never created. */
export async function checkFolder(
  folder: string,
  dataDir: string,
): Promise<{ sameDrive: boolean }> {
  if (folder === '') throw new BackupError('unset', 'No backup folder is set');
  if (!isAbsolute(folder)) throw new BackupError('notAbsolute', 'The path is not a full path');
  let info;
  try {
    info = await stat(folder);
  } catch (error) {
    throw toBackupError(error);
  }
  if (!info.isDirectory()) throw new BackupError('missing', 'This is a file, not a folder');
  if (inside(await realpath(dataDir), await realpath(folder))) {
    throw new BackupError('insideData', 'The folder is inside the data folder of Beacon');
  }
  try {
    await access(folder, constants.R_OK | constants.W_OK);
  } catch {
    throw new BackupError('notWritable', 'Beacon may not write in this folder');
  }
  return { sameDrive: info.dev === (await stat(dataDir)).dev };
}

export async function readManifest(dir: string): Promise<BackupManifest | null> {
  try {
    const parsed = manifestSchema.safeParse(
      JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The complete backups in a folder, newest first; of one server, or of all. */
export async function listBackups(folder: string, serverId?: string): Promise<BackupInfo[]> {
  const found: BackupInfo[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.endsWith(PARTIAL)) continue;
    if (!entry.name.startsWith('Beacon ')) continue;
    const manifest = await readManifest(join(folder, entry.name));
    if (!manifest || (serverId !== undefined && manifest.serverId !== serverId)) continue;
    found.push({ name: entry.name, at: manifest.createdAt, bytes: manifest.bytes });
  }
  return found.sort((a, b) => b.at.localeCompare(a.at));
}

/** `Beacon 2026-12-26 03-00-00`, in local time. */
export function backupName(at: Date): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const day = [at.getFullYear(), two(at.getMonth() + 1), two(at.getDate())].join('-');
  const time = [two(at.getHours()), two(at.getMinutes()), two(at.getSeconds())].join('-');
  return `Beacon ${day} ${time}`;
}

export const README_TEXT = `Beacon backups
==============

Each "Beacon <date> <time>" folder is one complete backup: shows, venues, cues, users, settings and
your own fixture profiles. Beacon deletes the oldest ones by itself. Keep this file here: Beacon uses
it to see that the drive is connected.

To get one show back
--------------------
In Beacon, choose File > Import show and pick the show's file from the "Shows" folder of a backup.

To put everything back, for example on a new computer
-----------------------------------------------------
1. Install Beacon.
2. Stop it. On Windows: right-click the Beacon icon near the clock and choose Stop.
3. Open a command window and run, with the path of the backup you want:

   Windows:
     cd /d "%LOCALAPPDATA%\\Programs\\Beacon"
     node.exe app\\main.js restore-backup --from "E:\\Beacon 2026-01-31 03-00-00"

   From the source code:
     node apps/server/dist/main.js restore-backup --from "/mnt/usb/Beacon 2026-01-31 03-00-00"

4. Start Beacon again and sign in.

What Beacon had before is kept, in a folder named "replaced-..." in its data folder.

Not in a backup: the Planning Center secret (connect Planning Center again after restoring), the
HTTPS certificate, and older versions of shows (snapshots). PINs and passwords are stored scrambled,
but a short PIN can be guessed by somebody who has a backup: keep this folder private.
`;
