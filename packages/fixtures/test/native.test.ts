import { fixtureProfileSchema } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  ImportError,
  NATIVE_FORMAT,
  NATIVE_VERSION,
  exportNative,
  importGdtf,
  importNative,
  importQlcPlus,
  toNative,
} from '../src/index.js';
import { loadOfl, readBytes, readText } from './helpers.js';

const samples = {
  ofl: () => loadOfl('chauvet-dj', 'intimidator-spot-110').profile,
  'ofl pixel bar': () => loadOfl('starway', 'stickolor-1210uhd').profile,
  gdtf: () => importGdtf(readBytes('gdtf', 'beacon-test-spot.gdtf'), { idSeed: 'a' }).profile,
  qlcplus: () =>
    importQlcPlus(readText('qlcplus', 'chauvet-intimidator-spot-255-irc.qxf'), { idSeed: 'b' })
      .profile,
};

describe('native format', () => {
  for (const [name, make] of Object.entries(samples)) {
    it(`round-trips an imported ${name} profile losslessly`, () => {
      const profile = make();
      const json = exportNative(profile);
      expect(importNative(json)).toEqual(profile);
      // also from an already parsed value, and with compact output
      expect(importNative(JSON.parse(json) as unknown)).toEqual(profile);
      expect(importNative(exportNative(profile, 0))).toEqual(profile);
    });
  }

  it('wraps the profile in a versioned envelope', () => {
    const profile = samples.ofl();
    expect(toNative(profile)).toEqual({ format: 'beacon-fixture', version: 1, profile });
    expect(JSON.parse(exportNative(profile))).toMatchObject({
      format: NATIVE_FORMAT,
      version: NATIVE_VERSION,
    });
    expect(NATIVE_FORMAT).toBe('beacon-fixture');
    expect(NATIVE_VERSION).toBe(1);
  });

  it('produces profiles that satisfy the core schema', () => {
    for (const make of Object.values(samples)) {
      expect(fixtureProfileSchema.safeParse(importNative(exportNative(make()))).success).toBe(true);
    }
  });

  it('rejects malformed input with ImportError', () => {
    const profile = samples.ofl();
    const envelope = JSON.parse(exportNative(profile)) as Record<string, unknown>;

    expect(() => importNative('{not json')).toThrow(/not valid JSON/);
    expect(() => importNative(42)).toThrow(ImportError);
    expect(() => importNative(null)).toThrow(ImportError);
    expect(() => importNative({ ...envelope, format: 'something-else' })).toThrow(
      /not a Beacon fixture file/,
    );
    expect(() => importNative({ ...envelope, version: 2 })).toThrow(
      /unsupported Beacon fixture version 2/,
    );
    expect(() => importNative({ ...envelope, profile: { ...profile, modes: [] } })).toThrow(
      /invalid fixture profile/,
    );
    expect(() => importNative({ ...envelope, profile: undefined })).toThrow(ImportError);
  });

  it('refuses to export an invalid profile', () => {
    const profile = samples.ofl();
    expect(() => exportNative({ ...profile, modes: [] })).toThrow(ImportError);
  });
});
