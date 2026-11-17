import { defaultOutputConfig } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  describeIssues,
  errorsAt,
  issuesByPath,
  newOutput,
  newUniverse,
  nextFreeUniverse,
  parseAddresses,
  sameConfig,
  summarizeOutputs,
  validateDraft,
} from '../src/lib/output-config.js';

describe('output config helpers', () => {
  it('accepts the default configuration', () => {
    expect(validateDraft(defaultOutputConfig())).toEqual([]);
  });

  it('reports unicast outputs without addresses next to the field', () => {
    const config = defaultOutputConfig();
    const output = newOutput('artnet');
    config.universes[1] = {
      ...config.universes[1]!,
      outputs: [{ ...output, mode: 'unicast' } as typeof output],
    };
    const issues = validateDraft(config);
    expect(issues).toHaveLength(1);
    const map = issuesByPath(issues);
    expect(errorsAt(map, 'universes', 1, 'outputs', 0, 'unicastAddresses')).toMatch(/unicast/);
    expect(errorsAt(map, 'universes', 0)).toBeUndefined();

    const lines = describeIssues(config, issues, {
      universe: (n) => `Universe ${n}`,
      output: (n) => `output ${n}`,
    });
    expect(lines).toEqual([expect.stringMatching(/^Universe 2, output 1: /)]);
  });

  it('reports duplicate universes on the duplicate row', () => {
    const config = defaultOutputConfig();
    config.universes.push(newUniverse(1));
    const map = issuesByPath(validateDraft(config));
    expect(errorsAt(map, 'universes', 16, 'universe')).toMatch(/more than once/);
  });

  it('describes server-side issues with a bare path as plain messages', () => {
    const config = defaultOutputConfig();
    const lines = describeIssues(
      config,
      [{ path: ['universes'], message: 'Interface "eth9" not found' }],
      {
        universe: String,
        output: String,
      },
    );
    expect(lines).toEqual(['Interface "eth9" not found']);
  });

  it('parses and finds free universe numbers', () => {
    expect(parseAddresses('10.0.0.1, 10.0.0.2;10.0.0.3  10.0.0.4')).toEqual([
      '10.0.0.1',
      '10.0.0.2',
      '10.0.0.3',
      '10.0.0.4',
    ]);
    expect(parseAddresses('  ')).toEqual([]);
    const config = defaultOutputConfig();
    expect(nextFreeUniverse(config)).toBe(17);
    config.universes.splice(2, 1);
    expect(nextFreeUniverse(config)).toBe(3);
  });

  it('builds new outputs per protocol and keeps the chosen interface', () => {
    expect(newOutput('sacn')).toMatchObject({ protocol: 'sacn', mode: 'multicast', priority: 100 });
    const art = newOutput('artnet', { ...newOutput('sacn'), interface: '192.168.1.5' } as never);
    expect(art).toMatchObject({ protocol: 'artnet', mode: 'broadcast', interface: '192.168.1.5' });
  });

  it('summarises outputs and compares configs', () => {
    expect(summarizeOutputs([newOutput('sacn')])).toBe('sACN multicast');
    expect(summarizeOutputs([])).toBe('—');
    const a = defaultOutputConfig();
    const b = defaultOutputConfig();
    expect(sameConfig(a, b)).toBe(true);
    b.frameRateHz = 30;
    expect(sameConfig(a, b)).toBe(false);
  });
});
