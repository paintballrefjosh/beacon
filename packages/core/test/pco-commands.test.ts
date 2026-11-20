import { describe, expect, it } from 'vitest';
import {
  cueCreate,
  cueRecordSchema,
  cueUpdate,
  cuelistRecordSchema,
  newId,
  pcoCommands,
  pcoConfigure,
  pcoImportPlan,
  pcoMappingOptionsSchema,
  pcoStatusSchema,
  pcoSyncPlan,
} from '../src/index.js';
import type { CueId, CuelistId } from '../src/index.js';

const cuelistId = newId<CuelistId>();

describe('PCO command definitions', () => {
  it('connection commands are admin-only, UI-only under Show Lock and not MCP tools', () => {
    for (const def of pcoCommands.filter((c) => c.category === 'admin')) {
      expect(def.permission, def.name).toBe('integrations.manage');
      expect(def.showEdit, def.name).toBe(true);
      expect(def.mcp, def.name).toBe(false);
      expect(def.undoable, def.name).toBe(false);
    }
    expect(pcoConfigure.secretInputs).toEqual(['secret']);
  });

  it('import and sync need program.edit and are undoable', () => {
    for (const def of [pcoImportPlan, pcoSyncPlan]) {
      expect(def.permission).toBe('program.edit');
      expect(def.undoable).toBe(true);
    }
  });

  it('import input has the documented defaults', () => {
    const parsed = pcoImportPlan.input.parse({
      serviceTypeId: '1',
      planId: '2',
      target: { newCuelist: { name: 'Sunday' } },
    });
    expect(parsed.options).toEqual({
      includeHeaders: true,
      includePrePost: true,
      notes: 'both',
      songKey: false,
      numbering: { start: 1, step: 1 },
    });
  });

  it('validates ids, targets and numbering', () => {
    const base = { serviceTypeId: '1', planId: '2', target: { cuelistId } };
    expect(pcoImportPlan.input.safeParse(base).success).toBe(true);
    expect(pcoImportPlan.input.safeParse({ ...base, planId: '../x' }).success).toBe(false);
    expect(pcoImportPlan.input.safeParse({ ...base, target: {} }).success).toBe(false);
    expect(
      pcoImportPlan.input.safeParse({ ...base, target: { cuelistId, newCuelist: { name: 'x' } } })
        .success,
    ).toBe(false);
    expect(
      pcoImportPlan.input.safeParse({ ...base, options: { numbering: { start: 1, step: 0.001 } } })
        .success,
    ).toBe(false);
    expect(
      pcoImportPlan.input.safeParse({ ...base, options: { numbering: { start: 0, step: 1 } } })
        .success,
    ).toBe(false);
    expect(pcoImportPlan.input.safeParse({ ...base, options: { notes: 'html' } }).success).toBe(
      false,
    );
    expect(pcoSyncPlan.input.parse({ cuelistId }).dryRun).toBe(false);
  });

  it('configure rejects empty credentials and the status has no secret field', () => {
    expect(pcoConfigure.input.safeParse({ appId: '', secret: 'x' }).success).toBe(false);
    expect(pcoConfigure.input.safeParse({ appId: 'abc', secret: '' }).success).toBe(false);
    expect(Object.keys(pcoStatusSchema.shape)).toEqual(['configured', 'appId', 'lastTest']);
    expect(pcoMappingOptionsSchema.parse({}).notes).toBe('both');
  });
});

describe('external references', () => {
  const cue = {
    id: newId<CueId>(),
    cuelistId,
    number: '1',
    name: 'Welcome',
  };

  it('are optional on cues and cuelists and survive a parse', () => {
    expect(cueRecordSchema.parse(cue).externalRef).toBeUndefined();
    const ref = { source: 'pco', planId: '5', itemId: '9' } as const;
    expect(cueRecordSchema.parse({ ...cue, externalRef: ref }).externalRef).toEqual(ref);
    expect(
      cueRecordSchema.safeParse({ ...cue, externalRef: { ...ref, source: 'x' } }).success,
    ).toBe(false);
    const list = cuelistRecordSchema.parse({
      id: cuelistId,
      number: 1,
      name: 'Sunday',
      externalRef: {
        source: 'pco',
        serviceTypeId: '1',
        planId: '5',
        importedAt: '2026-11-20T10:00:00.000Z',
      },
    });
    expect(list.externalRef?.planId).toBe('5');
  });

  it('cue.create takes one and cue.update can clear it', () => {
    const ref = { source: 'pco', planId: '5', itemId: '9' };
    expect(cueCreate.input.parse({ cuelistId, externalRef: ref }).externalRef).toEqual(ref);
    const cueId = newId<CueId>();
    expect(cueUpdate.input.parse({ cueId, externalRef: null }).externalRef).toBeNull();
  });
});
