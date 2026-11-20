import { BeaconError } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import {
  ImportError,
  NATIVE_FORMAT,
  importGdtf,
  importGdtfXml,
  importNative,
  importOfl,
  importQlcPlus,
} from '@beacon/fixtures';
import type { GdtfImportResult, ImportResult } from '@beacon/fixtures';
import { slug } from './library-service.js';

export type ImportFormat = 'gdtf' | 'qlcplus' | 'ofl' | 'native';

export interface ImportedFile {
  profile: FixtureProfile;
  warnings: string[];
  format: ImportFormat;
  categories: string[];
  /** Wheel pictures found in a GDTF archive, by archive path (not yet checked). */
  imageFiles?: Record<string, Uint8Array>;
}

export interface ImportHints {
  /** Original file name, used to derive OFL keys and to give clearer errors. */
  filename?: string | undefined;
  /** OFL fixture files do not name their manufacturer; the caller can. */
  manufacturer?: string | undefined;
}

/** Largest upload accepted (a GDTF with 3D models can be several MB). */
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;

function isZip(bytes: Uint8Array): boolean {
  return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

function decode(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8').decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string, filename?: string): never {
  throw BeaconError.validation(message, filename ? [{ path: ['file'], message: filename }] : []);
}

function done(result: ImportResult, format: ImportFormat): ImportedFile {
  return {
    profile: result.profile,
    warnings: result.warnings,
    format,
    categories: result.categories ?? [],
  };
}

/**
 * Detect the format of an uploaded fixture file and convert it to a Beacon profile, without
 * saving anything. Understands GDTF (`.gdtf` zip, or a bare `description.xml`), QLC+ (`.qxf`),
 * Open Fixture Library JSON and Beacon native JSON.
 */
export function importFixtureFile(bytes: Uint8Array, hints: ImportHints = {}): ImportedFile {
  if (bytes.length === 0) fail('The file is empty', hints.filename);
  try {
    if (isZip(bytes)) {
      const result: GdtfImportResult = importGdtf(bytes);
      const imported = done(result, 'gdtf');
      if (result.resources.imageFiles) imported.imageFiles = result.resources.imageFiles;
      return imported;
    }

    const text = decode(bytes).trim();
    if (text.startsWith('<')) {
      const head = text.slice(0, 2000);
      if (/<FixtureDefinition[\s>]/.test(head)) return done(importQlcPlus(text), 'qlcplus');
      if (/<GDTF[\s>]/.test(head)) return done(importGdtfXml(text), 'gdtf');
      fail('This XML file is not a QLC+ (.qxf) or GDTF fixture definition', hints.filename);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      fail(
        'Unrecognised file. Beacon reads .gdtf, .qxf, Open Fixture Library .json and Beacon .json files',
        hints.filename,
      );
    }
    if (isRecord(json) && json['format'] === NATIVE_FORMAT) {
      return { profile: importNative(json), warnings: [], format: 'native', categories: [] };
    }
    if (isRecord(json) && typeof json['name'] === 'string' && Array.isArray(json['modes'])) {
      const fileKey = slug((hints.filename ?? '').replace(/\.[^.]*$/, '') || String(json['name']));
      const manufacturerName = hints.manufacturer?.trim();
      const result = importOfl(json, {
        manufacturerKey: slug(manufacturerName ?? 'unknown'),
        fixtureKey: fileKey,
        manufacturerName: manufacturerName || 'Unknown',
      });
      if (!manufacturerName) {
        result.warnings.unshift(
          'Open Fixture Library files do not say who makes the fixture. Set the manufacturer before adding it.',
        );
      }
      return done(result, 'ofl');
    }
    return fail(
      'Unrecognised JSON. Expected an Open Fixture Library fixture or a Beacon fixture file',
      hints.filename,
    );
  } catch (error) {
    if (error instanceof ImportError) fail(error.message, hints.filename);
    throw error;
  }
}
