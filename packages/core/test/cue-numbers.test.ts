import { describe, expect, it } from 'vitest';
import {
  compareCueNumbers,
  cueNumberSchema,
  cueNumberToHundredths,
  normalizeCueNumber,
} from '../src/index.js';

describe('cueNumberSchema', () => {
  it.each(['1', '1.5', '10.25', '0.5', '0.01', '999999', '2.50', '100'])('accepts %s', (n) => {
    expect(cueNumberSchema.safeParse(n).success).toBe(true);
  });

  it.each([
    ['0', 'zero'],
    ['0.00', 'zero with decimals'],
    ['-1', 'negative'],
    ['1.234', 'three decimals'],
    ['1.', 'trailing dot'],
    ['.5', 'leading dot'],
    ['01', 'leading zero'],
    ['1e3', 'exponent'],
    ['abc', 'letters'],
    ['', 'empty'],
    [' 1', 'whitespace'],
    ['1,5', 'comma'],
    ['1000000', 'too many digits'],
  ])('rejects %s (%s)', (n) => {
    expect(cueNumberSchema.safeParse(n).success).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(cueNumberSchema.safeParse(1).success).toBe(false);
  });
});

describe('compareCueNumbers', () => {
  it('sorts numerically, not lexicographically', () => {
    const sorted = ['10', '2', '1.5', '1', '1.25', '0.5', '100', '10.5'].sort(compareCueNumbers);
    expect(sorted).toEqual(['0.5', '1', '1.25', '1.5', '2', '10', '10.5', '100']);
  });

  it('orders "1" < "1.5" < "2" < "10"', () => {
    expect(compareCueNumbers('1', '1.5')).toBeLessThan(0);
    expect(compareCueNumbers('1.5', '2')).toBeLessThan(0);
    expect(compareCueNumbers('2', '10')).toBeLessThan(0);
    expect(compareCueNumbers('10', '2')).toBeGreaterThan(0);
  });

  it('treats equal values with different spelling as equal', () => {
    expect(compareCueNumbers('1.5', '1.50')).toBe(0);
    expect(compareCueNumbers('2', '2.00')).toBe(0);
  });

  it('handles 1.1 vs 1.10 vs 1.01 without float error', () => {
    expect(compareCueNumbers('1.1', '1.01')).toBeGreaterThan(0);
    expect(compareCueNumbers('1.10', '1.1')).toBe(0);
  });

  it('never throws and sorts invalid values last', () => {
    expect(['x', '2', '1'].sort(compareCueNumbers)).toEqual(['1', '2', 'x']);
    expect(compareCueNumbers('a', 'b')).toBeLessThan(0);
    expect(compareCueNumbers('a', 'a')).toBe(0);
  });
});

describe('cue number helpers', () => {
  it('converts to hundredths', () => {
    expect(cueNumberToHundredths('1')).toBe(100);
    expect(cueNumberToHundredths('1.5')).toBe(150);
    expect(cueNumberToHundredths('10.25')).toBe(1025);
    expect(cueNumberToHundredths('0.05')).toBe(5);
    expect(cueNumberToHundredths('bad')).toBeNaN();
  });

  it('normalizes trailing zeros', () => {
    expect(normalizeCueNumber('1.50')).toBe('1.5');
    expect(normalizeCueNumber('2.00')).toBe('2');
    expect(normalizeCueNumber('10.05')).toBe('10.05');
    expect(normalizeCueNumber('0.5')).toBe('0.5');
    expect(normalizeCueNumber('nope')).toBe('nope');
  });
});
