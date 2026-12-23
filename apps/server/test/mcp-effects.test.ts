import type { CueRecord, EffectInstance } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeAll } from './helpers.js';
import { callTool, mcpClient, mcpRig, okTool, textOf } from './mcp-helpers.js';

afterEach(disposeAll);

interface EffectResult {
  mode: string;
  effectId: string;
  fixtureNumbers: number[];
  description: string;
}

describe('MCP create_effect', () => {
  it('builds a tempo-locked color chase in the blind programmer and records it', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const silence = rig.universe();

    const { data, text } = await okTool<EffectResult>(c, 'create_effect', {
      targets: ['Front wash'],
      kind: 'chase',
      colors: ['red', 'blue', 'white'],
      rateMultiplier: 1,
      spreadDegrees: 360,
      intensity: 100,
    });
    expect(data.mode).toBe('blind');
    expect(data.fixtureNumbers).toEqual([101, 102, 103, 104, 105, 106, 107, 108]);
    expect(data.description).toMatch(/color chase through 3 colors/);
    expect(data.description).toMatch(/tempo x1/);
    expect(data.description).toMatch(/phase spread 360/);
    expect(text).toMatch(/Nothing changed on stage/);
    expect(rig.universe()).toEqual(silence);
    expect(rig.engine.programmerEffects).toHaveLength(0);

    const rec = await okTool(c, 'record_cue', {
      cuelist: 'Chases',
      createCuelist: true,
      cueNumber: '1',
    });
    expect(rec.text).toMatch(/Effects:/);
    const cuelist = (await rig.h.get<{ id: string }[]>('/cuelists')).body[0] as { id: string };
    const cues = (await rig.h.get<CueRecord[]>(`/cuelists/${cuelist.id}/cues`)).body;
    const effect = cues[0]?.effects[0] as EffectInstance;
    expect(effect).toMatchObject({
      id: data.effectId,
      kind: 'color-chase',
      rate: { mode: 'tempo', multiplier: 1 },
      phase: { spreadDeg: 360 },
      duty: 1,
    });
    expect(effect.colors).toHaveLength(3);
    expect(effect.targets.fixtureIds).toHaveLength(8);

    const state = await okTool<{ effects: string[] }>(c, 'get_cue_state', {
      cuelist: 'Chases',
      cue: '1',
    });
    expect(state.data.effects).toHaveLength(1);
    expect(state.data.effects[0]).toMatch(/color chase/);
  });

  it('builds waves and shapes, with a fixed rate in Hz', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const wave = await okTool<EffectResult>(c, 'create_effect', {
      targets: ['Back wash'],
      kind: 'waveform',
      waveform: 'sine',
      attribute: 'intensity',
      rateHz: 0.5,
      sizePercent: 60,
    });
    expect(wave.data.description).toMatch(/sine wave on Dimmer/);
    expect(wave.data.description).toMatch(/0\.5 Hz/);
    const shape = await okTool<EffectResult>(c, 'create_effect', {
      targets: ['301', '302'],
      kind: 'shape',
      shape: 'circle',
      rateMultiplier: 0.5,
      sizePercent: 30,
    });
    expect(shape.data.description).toMatch(/circle movement/);
    const turns = await okTool<EffectResult>(c, 'create_effect', {
      targets: ['Front wash'],
      kind: 'waveform',
      overlapPercent: 25,
      overlapRate: 'fixture',
    });
    expect(turns.data.description).toMatch(/take turns with 25% overlap .*one fixture's turn/);
    // The token's programmer is separate from the admin's.
    const buffer = (await rig.h.get<{ effects: EffectInstance[] }>('/programmer')).body;
    expect(buffer.effects).toEqual([]);
  });

  it('rejects incomplete requests with helpful errors', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const noColors = await callTool(c, 'create_effect', { targets: ['all'], kind: 'chase' });
    expect(noColors.isError).toBe(true);
    expect(textOf(noColors)).toMatch(/colors/);
    const both = await callTool(c, 'create_effect', {
      targets: ['all'],
      kind: 'waveform',
      rateHz: 1,
      rateMultiplier: 1,
    });
    expect(both.isError).toBe(true);
    const target = await callTool(c, 'create_effect', {
      targets: ['Balcony'],
      kind: 'waveform',
    });
    expect(target.isError).toBe(true);
    expect(textOf(target)).toMatch(/NOT_FOUND/);
  });

  it('is hidden from tokens that cannot edit the program', async () => {
    const rig = await mcpRig();
    const op = await mcpClient(rig, { role: 'operator' });
    const tools = (await op.client.listTools()).tools.map((t) => t.name);
    expect(tools).not.toContain('create_effect');
  });
});
