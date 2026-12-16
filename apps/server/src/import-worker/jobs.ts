import { BeaconError } from '@beacon/core';
import type { ErrorShape } from '@beacon/core';
import { ImportError } from '@beacon/fixtures';
import { importFixtureFile } from '../library/import-file.js';
import type { ImportHints, ImportedFile } from '../library/import-file.js';
import { keepProfileImages, prepareMvr } from '../mvr/prepare.js';
import type { PreparedMvr } from '../mvr/prepare.js';
import type { ProfileResourceFile } from '../uploads.js';
import { parseVistaShow } from '../vista/parse.js';
import type { ParsedVistaShow } from '../vista/parse.js';

/** A converted fixture file with the pictures worth keeping. */
export type PreparedFixtureFile = Omit<ImportedFile, 'imageFiles'> & {
  images: ProfileResourceFile[];
};

/** What the import worker can do: plain data in, plain data out. */
export interface ImportJobs {
  fixtureFile: { input: { bytes: Uint8Array; hints: ImportHints }; output: PreparedFixtureFile };
  mvr: { input: { bytes: Uint8Array; maxModelBytes: number }; output: PreparedMvr };
  vistaShow: { input: { bytes: Uint8Array }; output: ParsedVistaShow };
}
export type ImportJobName = keyof ImportJobs;

export interface ImportRequest {
  id: number;
  name: ImportJobName;
  input: unknown;
}
export type ImportReply =
  { id: number; ok: true; output: unknown } | { id: number; ok: false; error: ErrorShape };

const jobs: { [K in ImportJobName]: (input: ImportJobs[K]['input']) => ImportJobs[K]['output'] } = {
  fixtureFile: ({ bytes, hints }) => {
    const { imageFiles, ...imported } = importFixtureFile(bytes, hints);
    return { ...imported, ...keepProfileImages(imported.profile, imageFiles) };
  },
  mvr: ({ bytes, maxModelBytes }) => {
    try {
      return prepareMvr(bytes, maxModelBytes);
    } catch (error) {
      if (error instanceof ImportError) throw BeaconError.validation(error.message);
      throw error;
    }
  },
  vistaShow: ({ bytes }) => {
    try {
      return parseVistaShow(bytes);
    } catch {
      // The reader reports byte offsets, which mean nothing to the person importing.
      throw BeaconError.validation(
        'This could not be read as a Vista show file. Only shows saved by Vista 3.4 are known to work.',
      );
    }
  },
};

/** Run one job. Errors become their API shape, since class instances do not cross threads. */
export function runImportJob(request: ImportRequest): ImportReply {
  const { id, name, input } = request;
  try {
    return { id, ok: true, output: jobs[name](input as never) };
  } catch (error) {
    const known = BeaconError.is(error)
      ? error
      : BeaconError.validation(
          `The file could not be read (${error instanceof Error ? error.message : 'unknown error'})`,
        );
    return { id, ok: false, error: known.toJSON() };
  }
}
