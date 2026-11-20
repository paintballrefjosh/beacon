import type { CueRecord, CuelistRecord } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeAll } from './helpers.js';
import { callTool, mcpClient, mcpRig, okTool, textOf } from './mcp-helpers.js';
import { MockPco, sundayServiceTypes } from './pco-mock.js';

afterEach(disposeAll);

async function setup(connect = true) {
  const mock = await new MockPco().start();
  mock.serviceTypes = sundayServiceTypes();
  const rig = await mcpRig({ server: { pco: { baseUrl: mock.url } } });
  if (connect) await rig.h.ok('pco.configure', { appId: mock.appId, secret: mock.secret });
  return { rig, mock };
}

interface ToolData {
  stage: 'choose_service_type' | 'choose_plan' | 'imported';
  serviceTypes?: { id: string; name: string }[];
  plans?: { id: string; title: string; itemsCount: number }[];
  imported?: { cuelist: { id: string; number: number; name: string }; counts: { created: number } };
  pendingReview?: boolean;
}

describe('MCP tool import_service_plan', () => {
  it('lists service types, then upcoming plans, then imports into a new cuelist', async () => {
    const { rig } = await setup();
    const ai = await mcpClient(rig, { role: 'programmer' }, 'Claude');

    const step1 = await okTool<ToolData>(ai, 'import_service_plan');
    expect(step1.data.stage).toBe('choose_service_type');
    expect(step1.data.serviceTypes?.map((s) => s.name)).toEqual([
      'Sunday Morning',
      'Wednesday Youth',
    ]);

    const step2 = await okTool<ToolData>(ai, 'import_service_plan', { serviceType: 'sunday' });
    expect(step2.data.stage).toBe('choose_plan');
    expect(step2.data.plans).toEqual([
      { id: '5001', title: 'Advent 1', date: '2026-11-29T10:00:00Z', itemsCount: 12 },
    ]);

    const before = rig.universe();
    const step3 = await okTool<ToolData>(ai, 'import_service_plan', {
      serviceType: 'Sunday Morning',
      planId: 'next',
      includeHeaders: false,
      notes: 'notes',
      noteCategories: ['Lighting'],
    });
    expect(step3.data.stage).toBe('imported');
    expect(step3.data.imported?.counts.created).toBe(9);
    expect(step3.data.imported?.cuelist.name).toBe('Advent 1');
    expect(step3.data.pendingReview).toBe(true);
    expect(step3.text).toContain('PENDING REVIEW');

    const list = step3.data.imported?.cuelist as { id: string };
    const cues = (await rig.h.get<CueRecord[]>(`/cuelists/${list.id}/cues`)).body;
    expect(cues).toHaveLength(9);
    for (const cue of cues) {
      expect(cue.review).toMatchObject({
        status: 'pending',
        previous: null,
        by: { displayName: 'Claude' },
      });
      expect(cue.externalRef?.source).toBe('pco');
      expect(cue.values).toEqual({});
    }
    expect(cues[0]?.notes).toBe('Lighting: House to half, stage warm wash');
    // Nothing on stage changed, and the AI's programmer is still blind.
    expect(rig.universe()).toEqual(before);
    expect((await rig.h.get<CuelistRecord>(`/cuelists/${list.id}`)).body.externalRef?.planId).toBe(
      '5001',
    );

    // The AI can undo its own import.
    const undone = await okTool<{ applied: number }>(ai, 'undo');
    expect(undone.data.applied).toBe(1);
    expect((await rig.h.get<CuelistRecord[]>('/cuelists')).body.map((l) => l.id)).not.toContain(
      list.id,
    );
  });

  it('is hidden without program.edit and refused under Show Lock', async () => {
    const { rig } = await setup();
    const operator = await mcpClient(rig, { role: 'operator' }, 'Reader');
    const names = (await operator.client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('import_service_plan');

    const ai = await mcpClient(rig, { role: 'programmer' }, 'Claude');
    expect((await ai.client.listTools()).tools.map((t) => t.name)).toContain('import_service_plan');
    await rig.h.ok('show.lock');
    const locked = await callTool(ai, 'import_service_plan', {
      serviceType: '1001',
      planId: '5001',
    });
    expect(locked.isError).toBe(true);
    expect(textOf(locked)).toContain('SHOW_LOCKED');
    expect((await rig.h.get<CuelistRecord[]>('/cuelists')).body).toHaveLength(1); // house look only
  });

  it('explains when Planning Center is not connected and never exposes the secret', async () => {
    const { rig, mock } = await setup(false);
    const ai = await mcpClient(rig, { role: 'programmer' }, 'Claude');
    const result = await callTool(ai, 'import_service_plan');
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('not connected');

    await rig.h.ok('pco.configure', { appId: mock.appId, secret: mock.secret });
    mock.rejectAll = true;
    const rejected = await callTool(ai, 'import_service_plan');
    expect(rejected.isError).toBe(true);
    expect(textOf(rejected)).toContain('Planning Center rejected the token');
    expect(JSON.stringify(rejected)).not.toContain(mock.secret);

    // Admin-only commands are not generated MCP tools.
    const tools = (await ai.client.listTools()).tools.map((t) => t.name);
    expect(tools.filter((n) => n.includes('pco'))).toEqual([]);
  });
});
