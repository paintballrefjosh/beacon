import { afterEach, describe, expect, it } from 'vitest';
import { ALL_COMMAND_DEFINITIONS } from '@beacon/core';
import { toolNameFor } from '../src/mcp/generated.js';
import { createToken, disposeAll } from './helpers.js';
import { callTool, mcpClient, mcpRig, okTool, textOf } from './mcp-helpers.js';

afterEach(disposeAll);

const HIGH_LEVEL = [
  'describe_rig',
  'find_fixtures',
  'list_cuelists',
  'get_cuelist',
  'get_cue_state',
  'get_live_state',
  'create_look',
  'create_effect',
  'record_cue',
  'apply_preset',
  'set_attribute',
  'select',
  'go',
  'back',
  'pause',
  'jump',
  'release',
  'undo',
  'rdm_status',
];

const EXCLUDED_COMMANDS = [
  'user.create',
  'user.update',
  'user.delete',
  'user.setPin',
  'role.setPermissions',
  'token.create',
  'token.revoke',
  'settings.update',
  'layout.save',
  'layout.delete',
  'layout.publish',
  'layout.unpublish',
  'show.delete',
  'snapshot.restore',
  'show.unlock',
  'cue.approve',
  'cue.reject',
];

describe('MCP initialize', () => {
  it('negotiates the protocol and returns instructions with the safety briefing', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    expect(c.client.getServerVersion()).toMatchObject({ name: 'beacon' });
    const caps = c.client.getServerCapabilities();
    expect(caps).toMatchObject({ tools: {}, resources: {}, prompts: {} });
    const instructions = c.client.getInstructions() ?? '';
    expect(instructions).toMatch(/BLIND/);
    expect(instructions).toMatch(/Show Lock/);
    expect(instructions).toMatch(/pending review/);
    expect(instructions).toMatch(/STAGE LEFT/);
    expect(instructions).toMatch(/percent/i);
    expect(c.transport.sessionId).toBeTruthy();
  });

  it('accepts clients speaking older protocol revisions', async () => {
    const rig = await mcpRig();
    const { secret } = await createToken(rig.h.server, rig.h.admin.cookie, { role: 'programmer' });
    for (const version of ['2025-06-18', '2025-03-26', '2024-11-05']) {
      const res = await fetch(`${rig.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: version,
            capabilities: {},
            clientInfo: { name: 'old-client', version: '1' },
          },
        }),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain(`"protocolVersion":"${version}"`);
      expect(res.headers.get('mcp-session-id')).toBeTruthy();
    }
  });

  it('answers ping', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    await expect(c.client.ping()).resolves.toBeDefined();
  });
});

describe('MCP tools/list', () => {
  it('lists generated and high-level tools with valid names, schemas and annotations', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { role: 'admin' });
    const { tools } = await c.client.listTools();
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.description?.length ?? 0).toBeGreaterThan(20);
      expect(tool.annotations).toBeDefined();
    }
    for (const name of HIGH_LEVEL) expect(names).toContain(name);

    // One generated tool per MCP-enabled command: `beacon_<name with dots as underscores>`.
    const registered = new Set(rig.h.server.registry.list().map((d) => d.name));
    for (const def of ALL_COMMAND_DEFINITIONS.filter((d) => registered.has(d.name))) {
      const expected = toolNameFor(def.name);
      if (def.mcp) expect(names).toContain(expected);
      else expect(names).not.toContain(expected);
    }
    expect(names).toContain('beacon_cuelist_go');
    expect(names).toContain('beacon_programmer_setAttribute');
  });

  it('never offers admin or secret-bearing commands, even to an Admin token', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { role: 'admin' });
    const names = (await c.client.listTools()).tools.map((t) => t.name);
    for (const command of EXCLUDED_COMMANDS) {
      expect(names, command).not.toContain(toolNameFor(command));
    }
    expect(names.filter((n) => /user|token|role_|layout|settings/.test(n))).toEqual([]);
    // They are excluded by an explicit flag on the definition, not by a list in the server.
    const flagged = ALL_COMMAND_DEFINITIONS.filter((d) => !d.mcp).map((d) => d.name);
    for (const command of EXCLUDED_COMMANDS) expect(flagged).toContain(command);
    // Calling one anyway is a protocol error: the tool does not exist.
    await expect(callTool(c, 'beacon_token_create', { name: 'x', role: 'admin' })).rejects.toThrow(
      /Unknown tool/,
    );
  });

  it('marks tools with read-only, destructive and idempotent hints', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { role: 'admin' });
    const byName = new Map((await c.client.listTools()).tools.map((t) => [t.name, t]));
    expect(byName.get('beacon_system_ping')?.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect(byName.get('beacon_cue_delete')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(byName.get('beacon_cue_create')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(byName.get('beacon_programmer_setIntensity')?.annotations?.idempotentHint).toBe(true);
    expect(byName.get('describe_rig')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('record_cue')?.annotations?.readOnlyHint).toBe(false);
    const description = byName.get('beacon_cuelist_go')?.description ?? '';
    expect(description).toMatch(/playback\.run/);
    expect(description).toMatch(/Show Lock/);
    expect(byName.get('beacon_cue_update')?.description).toMatch(/Undoable/);
  });

  it('filters tools by the permissions of the token', async () => {
    const rig = await mcpRig();
    const operator = await mcpClient(rig, { role: 'operator' }, 'operator token');
    const viewer = await mcpClient(rig, { permissions: ['show.view'] }, 'view only');
    const programmer = await mcpClient(rig, { role: 'programmer' }, 'programmer token');

    const operatorTools = (await operator.client.listTools()).tools.map((t) => t.name);
    expect(operatorTools).toEqual(
      expect.arrayContaining([
        'describe_rig',
        'go',
        'back',
        'jump',
        'release',
        'beacon_cuelist_go',
      ]),
    );
    expect(operatorTools).not.toContain('create_look');
    expect(operatorTools).not.toContain('record_cue');
    expect(operatorTools).not.toContain('beacon_cue_create');
    expect(operatorTools).not.toContain('beacon_fixture_add');

    const viewerTools = (await viewer.client.listTools()).tools.map((t) => t.name);
    expect(viewerTools).toEqual(
      expect.arrayContaining(['describe_rig', 'find_fixtures', 'get_cue_state', 'undo']),
    );
    for (const hidden of ['go', 'create_look', 'record_cue', 'beacon_cuelist_go', 'rdm_status']) {
      expect(viewerTools).not.toContain(hidden);
    }

    const programmerTools = (await programmer.client.listTools()).tools.map((t) => t.name);
    expect(programmerTools).toEqual(
      expect.arrayContaining(['create_look', 'record_cue', 'beacon_cue_create', 'go']),
    );
    // Patching is Admin-only.
    expect(programmerTools).not.toContain('beacon_fixture_add');
    expect(programmerTools).not.toContain('beacon_fixture_delete');
  });
});

describe('MCP tools/call: generated tools', () => {
  it('runs a command and returns structured output with a text summary', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const ping = await callTool(c, 'beacon_system_ping', { echo: 'hi' });
    expect(ping.isError).toBeFalsy();
    expect(ping.structuredContent).toMatchObject({ pong: true, echo: 'hi' });
    expect(textOf(ping)).toContain('"pong":true');

    const created = await callTool(c, 'beacon_group_create', {
      name: 'Specials',
      fixtureIds: [rig.heads[0]?.id],
    });
    expect(created.isError).toBeFalsy();
    expect(created.structuredContent).toMatchObject({ name: 'Specials' });
    expect(textOf(created)).toMatch(/Created group/);
    const groups = await rig.h.get<{ name: string }[]>('/groups');
    expect(groups.body.map((g) => g.name)).toContain('Specials');
  });

  it('reports command failures as tool errors with the Beacon error code', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);

    const invalid = await callTool(c, 'beacon_cuelist_create', { name: 123 });
    expect(invalid.isError).toBe(true);
    expect(textOf(invalid)).toMatch(/VALIDATION/);
    expect(invalid._meta?.['beacon/error']).toMatchObject({ code: 'VALIDATION' });

    const missing = await callTool(c, 'beacon_cue_update', {
      cueId: '01a1ec2e-9b93-74c4-a4e2-d5f683e26927',
      name: 'x',
    });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/NOT_FOUND/);

    // A token lacking the permission: the tool is not listed, and calling it is refused.
    const viewer = await mcpClient(rig, { permissions: ['show.view'] }, 'viewer');
    const refused = await callTool(viewer, 'beacon_cuelist_create', { name: 'No' });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/FORBIDDEN/);
    expect(textOf(refused)).toMatch(/program\.edit/);
  });

  it('rejects the old split-timing fields in record_cue and the generated cue tools, naming fadeSec', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    for (const old of ['fadeInSec', 'fadeOutSec', 'delayInSec']) {
      const result = await callTool(c, 'record_cue', {
        cuelist: 'Main',
        createCuelist: true,
        [old]: 1,
      });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/VALIDATION/);
      expect(textOf(result)).toMatch(/fadeSec/);
    }
    const generated = await callTool(c, toolNameFor('cue.setTiming'), {
      cueId: '01a1ec2e-9b93-74c4-a4e2-d5f683e26927',
      timing: { fadeInSec: 2 },
    });
    expect(generated.isError).toBe(true);
    expect(textOf(generated)).toMatch(/fadeSec/);
    // The tool description and schema tell the model about the single time.
    const tools = await c.client.listTools();
    const record = tools.tools.find((t) => t.name === 'record_cue');
    expect(record?.description).toMatch(/"fadeSec"/);
    expect(JSON.stringify(record?.inputSchema)).toContain('fadeSec');
    expect(JSON.stringify(record?.inputSchema)).not.toContain('fadeInSec');
  });

  it('turns an unknown tool into a protocol error, not a tool result', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    await expect(callTool(c, 'does_not_exist')).rejects.toThrow(/Unknown tool/);
  });

  it('runs every call as the token with via mcp (audit)', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { role: 'programmer' }, 'Claude');
    await okTool(c, 'beacon_group_create', { name: 'Audited', fixtureIds: [rig.heads[0]?.id] });
    const audit = await rig.h.get<
      { command: string; actor: { id: string; via: string; kind: string; displayName: string } }[]
    >(`/audit?actor=${c.tokenId}`);
    const entry = audit.body.find((e) => e.command === 'group.create');
    expect(entry?.actor).toMatchObject({
      id: c.tokenId,
      kind: 'token',
      via: 'mcp',
      displayName: 'Claude',
    });
  });
});

describe('MCP high-level tools', () => {
  it('describe_rig groups fixtures by type and describes positions in stage words', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const { data, text } = await okTool<{
      fixtureCount: number;
      types: { name: string; capabilities: string[]; fixtureNumbers: number[] }[];
      groups: { name: string; fixtureNumbers: number[]; location: string }[];
      fixtures: { number: number; location: string; groups: string[] }[];
      presets: { name: string }[];
    }>(c, 'describe_rig');
    expect(data.fixtureCount).toBe(14);
    expect(data.types).toHaveLength(3);
    const par = data.types.find((t) => t.name.includes('RGBW Par'));
    expect(par?.capabilities).toContain('RGBW color mixing');
    expect(data.types.find((t) => t.name.includes('Spot'))?.capabilities).toContain(
      'moving head (pan/tilt)',
    );
    expect(data.groups.map((g) => g.name)).toEqual(['Front wash', 'Back wash']);
    expect(data.presets.map((p) => p.name)).toEqual(
      expect.arrayContaining(['Warm Blue', 'Pulpit Focus']),
    );
    // x = +8 is audience-right = stage left; x = -7 is stage right.
    const head301 = data.fixtures.find((f) => f.number === 301);
    expect(head301?.location).toMatch(/far stage left/);
    expect(head301?.location).toMatch(/mid-stage/);
    const front101 = data.fixtures.find((f) => f.number === 101);
    expect(front101?.location).toMatch(/far stage right/);
    expect(front101?.location).toMatch(/downstage/);
    expect(front101?.groups).toEqual(['Front wash']);
    expect(text).toMatch(/\+x is audience-right = stage left/);
    expect(text).toContain('101–108');

    const summary = await okTool<{ fixtures?: unknown }>(c, 'describe_rig', { detail: 'summary' });
    expect(summary.data.fixtures).toBeUndefined();
  });

  it('find_fixtures searches by name, type, group, region and capability', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const numbers = async (args: Record<string, unknown>): Promise<number[]> =>
      (
        await okTool<{ fixtures: { number: number }[] }>(c, 'find_fixtures', args)
      ).data.fixtures.map((f) => f.number);

    expect(await numbers({ group: 'Front wash' })).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108,
    ]);
    expect(await numbers({ capability: 'moving head' })).toEqual([301, 302]);
    expect(await numbers({ capability: 'has color mixing', region: 'upstage' })).toEqual([
      201, 202, 203, 204,
    ]);
    expect(await numbers({ region: 'stage left', capability: 'RGBW' })).toEqual([
      106, 107, 108, 204,
    ]);
    // "audience left" is stage right.
    expect(await numbers({ region: 'audience left', group: 'Front wash' })).toEqual([
      101, 102, 103,
    ]);
    expect(await numbers({ type: 'back par' })).toEqual([201, 202, 203, 204]);
    expect(await numbers({ query: 'head 302' })).toEqual([302]);
    expect(await numbers({ numbers: '103-105' })).toEqual([103, 104, 105]);
    const none = await callTool(c, 'find_fixtures', { query: 'nothing like this' });
    expect(textOf(none)).toMatch(/No fixtures match/);
    const bad = await callTool(c, 'find_fixtures', { region: 'xyzzy' });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/region/);
  });

  it('create_look builds a blind look from intent and describes it', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const { data, text } = await okTool<{
      mode: string;
      lines: string[];
      fixtureNumbers: number[];
      groups: { label: string; intensityPercent: number; color: string }[];
    }>(c, 'create_look', { targets: ['Front wash'], color: 'blue', intensity: 70 });
    expect(data.mode).toBe('blind');
    expect(data.fixtureNumbers).toEqual([101, 102, 103, 104, 105, 106, 107, 108]);
    expect(data.groups).toHaveLength(1);
    expect(data.groups[0]).toMatchObject({
      label: 'Front wash (101–108)',
      intensityPercent: 70,
      color: 'blue',
    });
    expect(text).toContain('Front wash (101–108): 70%, blue');
    expect(text).toMatch(/Nothing changed on stage/);

    // Colors as hex and RGB; fixture numbers, ranges and "all"; presets and positions.
    const hex = await okTool<{ groups: { color: string }[] }>(c, 'create_look', {
      targets: ['201-202', '204'],
      color: '#ff7a00',
      intensity: 100,
    });
    expect(hex.data.groups[0]?.color).toMatch(/orange|amber|near/);
    const rgb = await okTool<{ lines: string[] }>(c, 'create_look', {
      targets: ['all'],
      color: { r: 255, g: 197, b: 143 },
      intensity: 40,
    });
    expect(rgb.data.lines.join(' ')).toMatch(/warm white/);

    const withPreset = await okTool<{ lines: string[]; notes: string[] }>(c, 'create_look', {
      targets: ['Front wash', '301-302'],
      presets: ['Warm Blue'],
      position: 'Pulpit Focus',
      intensity: 50,
    });
    expect(withPreset.data.lines.join('\n')).toMatch(/Front wash \(101–108\): 50%/);
    expect(withPreset.data.lines.join('\n')).toMatch(
      /Fixtures 301, 302: 50%, preset "Pulpit Focus"/,
    );
  });

  it('create_look rejects unknown targets, colors and empty requests with helpful errors', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const target = await callTool(c, 'create_look', { targets: ['Balcony'], intensity: 50 });
    expect(target.isError).toBe(true);
    expect(textOf(target)).toMatch(/NOT_FOUND/);
    expect(textOf(target)).toContain('Front wash');
    const color = await callTool(c, 'create_look', { targets: ['all'], color: 'splorange' });
    expect(color.isError).toBe(true);
    expect(textOf(color)).toMatch(/Unknown color/);
    const empty = await callTool(c, 'create_look', { targets: ['all'] });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toMatch(/VALIDATION/);
    const preset = await callTool(c, 'create_look', { targets: ['all'], presets: ['Nope'] });
    expect(textOf(preset)).toMatch(/No preset named "Nope"/);
    const notPosition = await callTool(c, 'create_look', {
      targets: ['301'],
      position: 'Warm Blue',
    });
    expect(notPosition.isError).toBe(true);
  });

  it('set_attribute, apply_preset and select edit the blind programmer', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const sel = await okTool<{ selectedFixtures: number[] }>(c, 'select', {
      targets: ['301', '302'],
    });
    expect(sel.data.selectedFixtures).toEqual([301, 302]);
    const pan = await okTool<{ mode: string; applied: number }>(c, 'set_attribute', {
      attribute: 'pan',
      percent: 30,
    });
    expect(pan.data).toMatchObject({ mode: 'blind', applied: 2 });
    expect(pan.text).toMatch(/blind: nothing changed on stage/);
    await okTool(c, 'set_attribute', { attribute: 'intensity', percent: 100, targets: ['301'] });
    await okTool(c, 'set_attribute', { attribute: 'tilt', delta: 10, targets: ['301-302'] });
    await okTool(c, 'apply_preset', { preset: 'Pulpit Focus' });
    const added = await okTool<{ selectedFixtures: number[] }>(c, 'select', {
      targets: ['101'],
      action: 'add',
    });
    expect(added.data.selectedFixtures).toEqual([301, 302, 101]);
    const colored = await okTool<{ applied: number }>(c, 'set_attribute', {
      attribute: 'color',
      color: 'lavender',
    });
    // Moving heads have no color control: the par is colored, the heads are skipped.
    expect(colored.data.applied).toBe(1);
    const cleared = await okTool<{ selectedFixtures: number[] }>(c, 'select', { action: 'clear' });
    expect(cleared.data.selectedFixtures).toEqual([]);

    const none = await callTool(c, 'set_attribute', { attribute: 'zoom', percent: 10 });
    expect(none.isError).toBe(true); // no selection
    const two = await callTool(c, 'set_attribute', { attribute: 'zoom', percent: 10, delta: 5 });
    expect(two.isError).toBe(true);
    expect(textOf(two)).toMatch(/exactly one/);

    const buffer = await okTool<{ programmer: { mode: string; fixturesProgrammed: number } }>(
      c,
      'get_live_state',
    );
    expect(buffer.data.programmer.mode).toBe('blind');
    expect(buffer.data.programmer.fixturesProgrammed).toBeGreaterThan(0);
  });

  it('record_cue stores the look and the cuelist tools and get_cue_state describe it', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    await okTool(c, 'create_look', { targets: ['Front wash'], color: 'warm white', intensity: 80 });
    const rec = await okTool<{
      cuelist: { number: number; created: boolean };
      cue: { number: string; mode: string; created: boolean };
      pendingReview: boolean;
    }>(c, 'record_cue', {
      cuelist: 'Sunday Service',
      createCuelist: true,
      cueNumber: '1',
      name: 'Welcome',
      fadeSec: 3,
    });
    expect(rec.data.cuelist.created).toBe(true);
    expect(rec.data.cue).toMatchObject({ number: '1', mode: 'blocked', created: true });
    expect(rec.data.pendingReview).toBe(true);
    expect(rec.text).toMatch(/PENDING REVIEW/);
    expect(rec.text).toContain('Front wash (101–108): 80%, warm white');

    // Without a number the next whole number is used; the programmer was cleared after recording.
    const empty = await callTool(c, 'record_cue', { cuelist: '1' });
    expect(empty.isError).toBe(true);
    expect(textOf(empty)).toMatch(/Nothing is set yet/);

    await okTool(c, 'create_look', { targets: ['Back wash'], color: 'amber', intensity: 60 });
    const second = await okTool<{ cue: { number: string } }>(c, 'record_cue', {
      cuelist: 'Sunday Service',
      name: 'Song 1',
      mode: 'tracking',
    });
    expect(second.data.cue.number).toBe('2');

    const lists = await okTool<{
      pendingReviewCount: number;
      cuelists: { number: number; name: string; cueCount: number; pendingReview: number }[];
    }>(c, 'list_cuelists');
    expect(lists.data.cuelists[0]).toMatchObject({
      name: 'Sunday Service',
      cueCount: 2,
      pendingReview: 2,
    });
    expect(lists.data.pendingReviewCount).toBe(2);

    const list = await okTool<{
      cues: { number: string; mode: string; review: string; fadeSec: number }[];
    }>(c, 'get_cuelist', { cuelist: 'sunday' });
    expect(list.data.cues.map((x) => [x.number, x.mode, x.review])).toEqual([
      ['1', 'blocked', 'pending'],
      ['2', 'tracking', 'pending'],
    ]);
    expect(list.data.cues[0]?.fadeSec).toBe(3);

    // The tracking cue inherits the front wash from cue 1.
    const state = await okTool<{ lines: string[]; cue: { review: string } }>(c, 'get_cue_state', {
      cuelist: '1',
      cue: '2',
    });
    expect(state.data.lines.join('\n')).toContain('Front wash (101–108): 80%, warm white');
    expect(state.data.lines.join('\n')).toMatch(/Back wash \(201–204\): 60%, (amber|near)/);
    expect(state.data.cue.review).toBe('pending');

    const missing = await callTool(c, 'get_cue_state', { cuelist: '1', cue: '99' });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/Cues: 1/);
  });

  it('get_live_state, go, back, jump and release drive playback', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    await okTool(c, 'create_look', { targets: ['Front wash'], color: 'red', intensity: 100 });
    await okTool(c, 'record_cue', {
      cuelist: 'Main',
      createCuelist: true,
      cueNumber: '1',
      fadeSec: 0,
    });
    await okTool(c, 'create_look', { targets: ['Back wash'], color: 'green', intensity: 100 });
    await okTool(c, 'record_cue', { cuelist: 'Main', cueNumber: '2', fadeSec: 0 });

    const idle = await okTool<{ onStage: string[]; cuelists: { activeCue: string | null }[] }>(
      c,
      'get_live_state',
    );
    expect(idle.data.onStage).toEqual([]);
    expect(idle.data.cuelists[0]?.activeCue).toBeNull();

    const go = await okTool<{ activeCue: string }>(c, 'go', { cuelist: 'Main' });
    expect(go.data.activeCue).toBe('1');
    const jump = await okTool<{ activeCue: string; cuePendingReview: boolean }>(c, 'jump', {
      cuelist: 'Main',
      cue: '2',
    });
    expect(jump.data).toMatchObject({ activeCue: '2', cuePendingReview: true });
    const back = await okTool<{ activeCue: string }>(c, 'back', { cuelist: 'Main' });
    expect(back.data.activeCue).toBe('1');
    const viaGo = await okTool<{ activeCue: string }>(c, 'go', { cuelist: 'Main', cue: '2' });
    expect(viaGo.data.activeCue).toBe('2');
    // Pause freezes the cuelist; the live state says so; a second call (toggle) resumes it.
    const paused = await okTool<{ paused: boolean; message: string }>(c, 'pause', {
      cuelist: 'Main',
    });
    expect(paused.data.paused).toBe(true);
    expect(paused.data.message).toMatch(/Paused cuelist 1/);
    const state = await okTool<{ cuelists: { paused: boolean }[] }>(c, 'get_live_state');
    expect(state.data.cuelists[0]?.paused).toBe(true);
    expect(state.text).toMatch(/PAUSED/);
    const resumed = await okTool<{ paused: boolean }>(c, 'pause', { cuelist: 'Main' });
    expect(resumed.data.paused).toBe(false);
    const explicit = await okTool<{ paused: boolean }>(c, 'pause', {
      cuelist: 'Main',
      paused: true,
    });
    expect(explicit.data.paused).toBe(true);
    // GO on a paused cuelist resumes it and stays on the cue.
    const resume = await okTool<{ activeCue: string }>(c, 'go', { cuelist: 'Main' });
    expect(resume.data.activeCue).toBe('2');

    const live = await okTool<{ onStage: string[]; cuelists: { activeCue: string | null }[] }>(
      c,
      'get_live_state',
    );
    expect(live.data.cuelists[0]?.activeCue).toBe('2');
    expect(live.text).toMatch(/Cuelist 1 "Main": playing cue 2/);

    const released = await okTool<{ released: number }>(c, 'release', { cuelist: 'Main' });
    expect(released.data.released).toBe(1);
    const all = await okTool<{ released: number }>(c, 'release', { all: true });
    expect(all.data.released).toBeGreaterThanOrEqual(0);
    const bad = await callTool(c, 'release', {});
    expect(bad.isError).toBe(true);
  });

  it('undo reverses the last change of this token and rdm_status is a stub', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { role: 'admin' });
    await okTool(c, 'create_look', { targets: ['all'], intensity: 50 });
    await okTool(c, 'record_cue', { cuelist: 'Temp', createCuelist: true });
    const before = await okTool<{ cuelists: { cueCount: number }[] }>(c, 'list_cuelists');
    expect(before.data.cuelists[0]?.cueCount).toBe(1);
    const undone = await okTool<{ applied: number; undone: string[] }>(c, 'undo');
    expect(undone.data.applied).toBe(1);
    expect(undone.data.undone.join()).toMatch(/Recorded cue 1/);
    const after = await okTool<{ cuelists: { cueCount: number }[] }>(c, 'list_cuelists');
    expect(after.data.cuelists[0]?.cueCount).toBe(0);
    const nothing = await okTool<{ applied: number }>(c, 'undo', { steps: 50 });
    expect(nothing.data.applied).toBeGreaterThanOrEqual(0);

    const rdm = await okTool<{ available: boolean }>(c, 'rdm_status');
    expect(rdm.data.available).toBe(false);
    expect(rdm.text).toMatch(/RDM not available yet/);
  });

  it('keeps a separate undo history per token', async () => {
    const rig = await mcpRig();
    const a = await mcpClient(rig, { role: 'programmer' }, 'AI one');
    const b = await mcpClient(rig, { role: 'programmer' }, 'AI two');
    await okTool(a, 'create_look', { targets: ['all'], intensity: 10 });
    await okTool(a, 'record_cue', { cuelist: 'One', createCuelist: true });
    const other = await okTool<{ applied: number }>(b, 'undo');
    expect(other.data.applied).toBe(0);
    const mine = await okTool<{ applied: number }>(a, 'undo');
    expect(mine.data.applied).toBe(1);
  });
});
