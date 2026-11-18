import { describe, expect, it } from 'vitest';
import { originAllowed } from '../src/mcp/gateway.js';
import { COLOR_NAMES, nameColor, parseColor } from '../src/mcp/colors.js';
import { toolNameFor } from '../src/mcp/generated.js';
import { rangeText, zoneOf } from '../src/mcp/rig.js';

describe('tool names', () => {
  it('turns command names into valid MCP tool names', () => {
    expect(toolNameFor('cuelist.go')).toBe('beacon_cuelist_go');
    expect(toolNameFor('programmer.setColor')).toBe('beacon_programmer_setColor');
    expect(toolNameFor('undo')).toBe('beacon_undo');
    expect(toolNameFor('a.b.c')).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });
});

describe('colour names', () => {
  it('knows the colours a lighting designer says', () => {
    for (const name of [
      'red',
      'blue',
      'warm white',
      'congo blue',
      'amber',
      'lavender',
      'magenta',
    ]) {
      expect(COLOR_NAMES, name).toContain(name);
      expect(parseColor(name).label).toBeTruthy();
    }
    expect(parseColor('Warm  White').label).toBe('warm white');
  });

  it('accepts hex and RGB and describes colours in words', () => {
    const hex = parseColor('#0000ff');
    expect(hex.intent.b).toBeGreaterThan(hex.intent.r);
    expect(nameColor({ r: 0, g: 0, b: 1 })).toBe('blue');
    expect(nameColor({ r: 1, g: 0, b: 0 })).toBe('red');
    expect(parseColor({ r: 255, g: 255, b: 255 }).intent).toMatchObject({ r: 1, g: 1, b: 1 });
  });

  it('rejects what it cannot understand with the list of known names', () => {
    expect(() => parseColor('splorange')).toThrow(/Unknown colour/);
    expect(() => parseColor('#12345')).toThrow(/colour/i);
  });
});

describe('stage geometry', () => {
  const plan = { widthM: 20, depthM: 12 };
  it('puts +x on stage left (audience right) and +y upstage', () => {
    expect(zoneOf({ x: 8, y: 6, z: 5 }, plan)).toMatchObject({ side: 'left', depth: 'mid-stage' });
    expect(zoneOf({ x: -8, y: 1, z: 0 }, plan)).toMatchObject({
      side: 'right',
      depth: 'downstage',
    });
    expect(zoneOf({ x: 0, y: 11, z: 5 }, plan)).toMatchObject({ side: 'center', depth: 'upstage' });
  });

  it('writes number ranges compactly', () => {
    expect(rangeText([101, 102, 103, 104])).toBe('101–104');
    expect(rangeText([1, 3, 4, 5, 9])).toBe('1, 3–5, 9');
    expect(rangeText([7])).toBe('7');
  });
});

describe('origin check', () => {
  const host = '127.0.0.1:3000';
  it('lets the server own origin through, loopback names and IP addresses', () => {
    expect(originAllowed('http://127.0.0.1:3000', host, [], '127.0.0.1')).toBe(true);
    expect(originAllowed('http://localhost:3000', 'localhost:3000', [], '127.0.0.1')).toBe(true);
    expect(originAllowed('http://192.168.1.20:3000', '192.168.1.20:3000', [], '0.0.0.0')).toBe(
      true,
    );
  });

  it('blocks foreign sites and rebound hostnames unless listed', () => {
    expect(originAllowed('https://evil.example', host, [], '127.0.0.1')).toBe(false);
    expect(
      originAllowed('http://rebound.example:3000', 'rebound.example:3000', [], '127.0.0.1'),
    ).toBe(false);
    expect(originAllowed('https://app.example', host, ['https://app.example'], '127.0.0.1')).toBe(
      true,
    );
    expect(originAllowed('not a url', host, [], '127.0.0.1')).toBe(false);
  });
});
