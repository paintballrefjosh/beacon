import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BeaconError,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  errorShapeSchema,
  toBeaconError,
} from '../src/index.js';

describe('BeaconError', () => {
  it('has the eight spec codes', () => {
    expect([...ERROR_CODES]).toEqual([
      'VALIDATION',
      'UNAUTHORIZED',
      'FORBIDDEN',
      'NOT_FOUND',
      'CONFLICT',
      'SHOW_LOCKED',
      'RATE_LIMITED',
      'INTERNAL',
    ]);
    for (const code of ERROR_CODES) expect(ERROR_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
  });

  it('serialises to the JSON shape and round-trips', () => {
    const err = BeaconError.validation('bad', [{ path: ['a', 0], message: 'nope', code: 'x' }]);
    const json = err.toJSON();
    expect(errorShapeSchema.parse(json)).toEqual(json);
    expect(JSON.parse(JSON.stringify(err))).toEqual(json);
    const back = BeaconError.fromShape(json);
    expect(back.code).toBe('VALIDATION');
    expect(back.issues).toEqual(json.issues);
  });

  it('omits empty issues/details and maps http status', () => {
    const err = BeaconError.notFound('missing');
    expect(err.toJSON()).toEqual({ code: 'NOT_FOUND', message: 'missing' });
    expect(err.httpStatus).toBe(404);
    expect(BeaconError.showLocked().httpStatus).toBe(423);
    expect(BeaconError.rateLimited().httpStatus).toBe(429);
  });

  it('toBeaconError normalises unknown errors and zod errors', () => {
    const internal = toBeaconError(new Error('secret'));
    expect(internal.code).toBe('INTERNAL');
    expect(JSON.stringify(internal.toJSON())).not.toContain('secret');

    const zodError = z.object({ a: z.number() }).safeParse({ a: 'x' }).error;
    const validation = toBeaconError(zodError);
    expect(validation.code).toBe('VALIDATION');
    expect(validation.issues?.[0]?.path).toEqual(['a']);

    const same = BeaconError.forbidden();
    expect(toBeaconError(same)).toBe(same);
    expect(BeaconError.is(same)).toBe(true);
    expect(BeaconError.is(new Error('x'))).toBe(false);
  });
});
