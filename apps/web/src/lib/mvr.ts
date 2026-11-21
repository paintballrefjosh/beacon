import type { MvrImportOptions } from '@beacon/core';

/** What the user chose in the MVR import wizard. */
export interface MvrOptions {
  fixtures: 'add' | 'replace' | 'skip';
  /** Number the new fixtures from `start` instead of the file's own numbers. */
  renumber: boolean;
  /** The renumber start as typed. */
  start: string;
  patch: boolean;
  positions: boolean;
  roomModel: boolean;
}

export const isStartValid = (text: string): boolean => {
  const n = Number(text);
  return text.trim() !== '' && Number.isInteger(n) && n >= 1 && n <= 999_999;
};

/** The `venue.importMvr` input for the chosen options. */
export function buildImportInput(
  uploadId: string,
  options: MvrOptions,
  dryRun: boolean,
): MvrImportOptions & { uploadId: string } {
  return {
    uploadId,
    dryRun,
    fixtures: options.fixtures,
    patch: options.patch,
    positions: options.positions,
    roomModel: options.roomModel,
    ...(options.renumber && isStartValid(options.start)
      ? { numbering: { start: Number(options.start) } }
      : {}),
  };
}
