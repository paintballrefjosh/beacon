import { describe, expect, it } from 'vitest';
import { limitAuditOf, readLimitAudit } from '../src/index.js';
import type { LimitHit } from '../src/index.js';

const hit = (fields: Partial<LimitHit> = {}): LimitHit => ({
  ruleId: 'r1',
  ruleName: 'House lights',
  notes: 'They stay readable.',
  outcome: 'override',
  fixtureId: 'f1',
  attribute: 'Dimmer',
  asked: 1,
  allowed: 0.8,
  ...fields,
});

describe('what the audit log keeps of limit hits', () => {
  it('puts lights together, with the furthest value asked for', () => {
    const audit = limitAuditOf('programmer.setValues', [
      hit({ asked: 0.9 }),
      hit({ fixtureId: 'f2', asked: 1 }),
      hit({ fixtureId: 'f3', asked: 0.85 }),
      hit({ ruleId: 'grand', ruleName: 'Grand master', fixtureId: '', attribute: 'Master' }),
    ]);
    expect(audit.count).toBe(4);
    expect(audit.hits).toEqual([
      {
        ruleId: 'r1',
        ruleName: 'House lights',
        outcome: 'override',
        attribute: 'Dimmer',
        asked: 1,
        allowed: 0.8,
        fixtureIds: ['f1', 'f2', 'f3'],
        lights: 3,
      },
      expect.objectContaining({ attribute: 'Master', fixtureIds: [], lights: 0 }),
    ]);
    expect(readLimitAudit(JSON.parse(JSON.stringify(audit)))).toEqual(audit);
  });

  it('stays short enough to be kept, and names every outcome', () => {
    const hits = Array.from({ length: 600 }, (_, i) =>
      hit({
        fixtureId: `${String(i).padStart(36, '0')}`,
        attribute: `Attribute${i % 200}`,
        notes: 'x'.repeat(1000),
        outcome: i === 599 ? 'kept' : 'clamped',
      }),
    );
    const audit = limitAuditOf('cue.update', hits);
    expect(JSON.stringify(audit).length).toBeLessThan(8 * 1024);
    expect(audit.count).toBe(600);
    expect(new Set(audit.hits.map((h) => h.outcome))).toEqual(new Set(['clamped', 'kept']));
  });

  it('reads entries of older versions, and says when nothing was kept', () => {
    const old = { command: 'cue.update', count: 2, hits: [hit(), hit({ fixtureId: 'f2' })] };
    expect(readLimitAudit(old)?.hits).toEqual([
      expect.objectContaining({ fixtureIds: ['f1', 'f2'], lights: 2 }),
    ]);
    expect(readLimitAudit({ truncated: true })).toBeNull();
  });
});
