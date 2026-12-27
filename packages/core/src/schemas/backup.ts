import { z } from 'zod';
import { timestampSchema } from './common.js';

/** Why a backup cannot be made (the UI has a sentence for each). */
export const BACKUP_PROBLEMS = [
  /** No folder is chosen. */
  'unset',
  /** The path is not a full one, such as `D:\Beacon` or `/mnt/nas/beacon`. */
  'notAbsolute',
  /** The folder is inside Beacon's own data folder. */
  'insideData',
  /** The folder is not there: the drive is unplugged or the network folder is not connected. */
  'missing',
  /** The folder is there but the backups Beacon made in it are not: probably an unplugged drive. */
  'empty',
  'notWritable',
  'full',
  /** The folder did not answer in time. */
  'timeout',
  'other',
] as const;
export const backupProblemSchema = z.enum(BACKUP_PROBLEMS);
export type BackupProblem = z.infer<typeof backupProblemSchema>;

export const backupInfoSchema = z.object({
  /** The name of its folder. */
  name: z.string(),
  at: timestampSchema,
  bytes: z.number().int().nonnegative(),
});
export type BackupInfo = z.infer<typeof backupInfoSchema>;

/** What the server remembers about its backups (a server-managed setting). */
export const backupStateSchema = z.object({
  /** Marks this server's backups, so that two servers can share a folder. */
  serverId: z.string(),
  last: backupInfoSchema.extend({ folder: z.string() }).nullable(),
  /** The last attempt failed; null after a backup that worked. */
  failure: z
    .object({ at: timestampSchema, problem: backupProblemSchema, message: z.string() })
    .nullable(),
});
export type BackupState = z.infer<typeof backupStateSchema>;

/** `GET /backups`. */
export const backupStatusSchema = z.object({
  running: z.boolean(),
  /** The last backup in the folder that is set now. */
  last: backupInfoSchema.nullable(),
  failure: backupStateSchema.shape.failure,
  /** When the next scheduled one is due; null when they are off. */
  nextAt: timestampSchema.nullable(),
  /** What is wrong with the folder now, without making a backup. */
  problem: backupProblemSchema.nullable(),
  /** The folder is on the same drive as Beacon's data: no help when that drive fails. */
  sameDrive: z.boolean(),
  /** This server's backups in the folder, newest first. */
  backups: z.array(backupInfoSchema),
});
export type BackupStatus = z.infer<typeof backupStatusSchema>;
