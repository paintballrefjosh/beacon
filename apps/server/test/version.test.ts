import { describe, expect, it } from 'vitest';
import { displayVersion, SERVER_VERSION } from '../src/version.js';

describe('the Beacon version', () => {
  it('is major.minor: the third number of package.json (always 0) is dropped', () => {
    expect(displayVersion('0.14.0')).toBe('0.14');
    expect(displayVersion('1.0.0')).toBe('1.0');
    expect(displayVersion('0.15.0-rc.1')).toBe('0.15-rc.1');
  });

  it('keeps an old three-number version that has a real third number', () => {
    expect(displayVersion('0.0.14')).toBe('0.0.14');
  });

  it('is what the server reports', () => {
    expect(SERVER_VERSION).toMatch(/^\d+\.\d+$/);
  });
});
