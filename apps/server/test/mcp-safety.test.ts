import { afterEach, describe, expect, it } from 'vitest';
import { createToken, disposeAll } from './helpers.js';
import { callTool, connect, mcpClient, mcpRig, okTool, textOf } from './mcp-helpers.js';

afterEach(disposeAll);

const ACCEPT = 'application/json, text/event-stream';

function post(baseUrl: string, headers: Record<string, string>, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: ACCEPT, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw', version: '1' },
  },
};

describe('MCP blind-first safety', () => {
  it('starts every MCP programmer blind and never changes the DMX output while building', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const before = rig.universe();
    const programmerCallsBefore = rig.engine.programmerCalls.length;

    const live = await okTool<{ programmer: { mode: string } }>(c, 'get_live_state');
    expect(live.data.programmer.mode).toBe('blind');

    await okTool(c, 'create_look', { targets: ['all'], color: 'red', intensity: 100 });
    await okTool(c, 'set_attribute', { attribute: 'intensity', percent: 30, targets: ['101'] });
    await okTool(c, 'apply_preset', { preset: 'Pulpit Focus', targets: ['301'] });
    await okTool(c, 'record_cue', { cuelist: 'Safe', createCuelist: true });

    expect(rig.universe()).toEqual(before);
    expect(rig.engine.programmerCalls.length).toBe(programmerCallsBefore);
    const after = await okTool<{ onStage: string[] }>(c, 'get_live_state');
    expect(after.data.onStage).toEqual([]);
  });

  it('cannot go live without programmer.live, and create_look needs programmer.blind', async () => {
    const rig = await mcpRig();
    // program.edit + blind only: no live permission.
    const blindOnly = await mcpClient(
      rig,
      { permissions: ['show.view', 'program.edit', 'programmer.blind'] },
      'blind only',
    );
    const refused = await callTool(blindOnly, 'beacon_programmer_setMode', { mode: 'live' });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/FORBIDDEN/);

    // Without programmer.blind the high-level look builder is not even offered.
    const noBlind = await mcpClient(
      rig,
      { permissions: ['show.view', 'program.edit'] },
      'no blind',
    );
    const names = (await noBlind.client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('create_look');
    expect(names).toContain('record_cue');
  });

  it('a token with programmer.live can go live only on request, and edits then reach the output', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { role: 'programmer' }, 'live capable');
    expect(
      (await okTool<{ programmer: { mode: string } }>(c, 'get_live_state')).data.programmer.mode,
    ).toBe('blind');
    await okTool(c, 'beacon_programmer_setMode', { mode: 'live' });
    const warned = await okTool<{ mode: string }>(c, 'set_attribute', {
      attribute: 'intensity',
      percent: 100,
      targets: ['101'],
    });
    expect(warned.data.mode).toBe('live');
    expect(warned.text).toMatch(/LIVE/);
    expect(rig.dmx(0)).toBe(255);
  });

  it('Show Lock blocks edits, programmer, undo and playback via MCP but not reads', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { role: 'admin' });
    await okTool(c, 'create_look', { targets: ['all'], intensity: 50 });
    await okTool(c, 'record_cue', { cuelist: 'Locked', createCuelist: true });
    await rig.h.ok('show.lock');

    for (const [tool, args] of [
      ['create_look', { targets: ['all'], intensity: 10 }],
      ['record_cue', { cuelist: 'Locked' }],
      ['set_attribute', { attribute: 'intensity', percent: 5, targets: ['101'] }],
      ['select', { targets: ['101'] }],
      ['go', { cuelist: 'Locked' }],
      ['back', { cuelist: 'Locked' }],
      ['jump', { cuelist: 'Locked', cue: '1' }],
      ['release', { all: true }],
      ['undo', {}],
      ['beacon_cuelist_create', { name: 'Nope' }],
      ['beacon_programmer_setMode', { mode: 'live' }],
    ] as const) {
      const result = await callTool(c, tool, args);
      expect(result.isError, tool).toBe(true);
      expect(textOf(result), tool).toMatch(/SHOW_LOCKED|Show Lock/);
      expect(result._meta?.['beacon/error'], tool).toMatchObject({ code: 'SHOW_LOCKED' });
    }
    expect(textOf(await callTool(c, 'create_look', { targets: ['all'], intensity: 10 }))).toMatch(
      /unlock|human|person/i,
    );

    // Reads and lock-independent tools still work.
    await okTool(c, 'describe_rig');
    await okTool(c, 'list_cuelists');
    await okTool(c, 'get_live_state');
    const state = await okTool<{ showLocked: boolean }>(c, 'get_live_state');
    expect(state.data.showLocked).toBe(true);
    await okTool(c, 'beacon_system_ping', {});

    // Nothing was recorded or played, and the AI cannot unlock.
    expect((await rig.h.get<{ cueCount?: number }[]>('/cuelists')).status).toBe(200);
    expect(rig.engine.playbackCalls.filter((x) => x.startsWith('go:'))).toEqual([]);
    expect(
      (await callTool(c, 'beacon_show_unlock', {}).catch((e: unknown) => String(e))) as unknown,
    ).toMatch(/Unknown tool/);
    expect(rig.h.server.services.system.settings.showLocked).toBe(true);

    // A person unlocks, the AI can work again.
    await rig.h.ok('show.unlock');
    await okTool(c, 'create_look', { targets: ['all'], intensity: 10 });
  });
});

describe('MCP authentication', () => {
  it('rejects a missing token with a helpful 401', async () => {
    const rig = await mcpRig();
    const res = await post(rig.baseUrl, {}, INIT);
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/Bearer/);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/Bearer bcn_/);
  });

  it('rejects session cookies, even those of an Admin', async () => {
    const rig = await mcpRig();
    const res = await post(rig.baseUrl, { cookie: rig.h.admin.cookie }, INIT);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/API tokens/);
    expect(body.error.message).toMatch(/not browser sessions/);
  });

  it('rejects an invalid, revoked or expired token', async () => {
    const rig = await mcpRig();
    const bad = await post(rig.baseUrl, { authorization: 'Bearer bcn_doesnotexist' }, INIT);
    expect(bad.status).toBe(401);
    const { secret, id } = await createToken(rig.h.server, rig.h.admin.cookie, {
      role: 'programmer',
    });
    const ok = await post(rig.baseUrl, { authorization: `Bearer ${secret}` }, INIT);
    expect(ok.status).toBe(200);
    await rig.h.ok('token.revoke', { tokenId: id });
    const revoked = await post(rig.baseUrl, { authorization: `Bearer ${secret}` }, INIT);
    expect(revoked.status).toBe(401);
  });

  it('ends an open session when its token is revoked', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    await okTool(c, 'describe_rig');
    await rig.h.ok('token.revoke', { tokenId: c.tokenId });
    await expect(callTool(c, 'describe_rig')).rejects.toThrow();
  });

  it('binds a session to the token that opened it', async () => {
    const rig = await mcpRig();
    const a = await mcpClient(rig, { role: 'programmer' }, 'A');
    const other = await createToken(rig.h.server, rig.h.admin.cookie, { role: 'admin', name: 'B' });
    const res = await post(
      rig.baseUrl,
      {
        authorization: `Bearer ${other.secret}`,
        'mcp-session-id': a.transport.sessionId as string,
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    );
    expect(res.status).toBe(404);
  });

  it('requires a session id after initialize and answers unknown sessions with 404', async () => {
    const rig = await mcpRig();
    const { secret } = await createToken(rig.h.server, rig.h.admin.cookie, { role: 'programmer' });
    const auth = { authorization: `Bearer ${secret}` };
    const noSession = await post(rig.baseUrl, auth, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    expect(noSession.status).toBe(400);
    const unknown = await post(
      rig.baseUrl,
      { ...auth, 'mcp-session-id': 'nope' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      },
    );
    expect(unknown.status).toBe(404);
    const get = await fetch(`${rig.baseUrl}/mcp`, {
      headers: { ...auth, accept: 'text/event-stream' },
    });
    expect(get.status).toBe(400);
  });

  it('ends a session on DELETE', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    expect(rig.h.server.mcp.sessionCount()).toBe(1);
    await c.transport.terminateSession();
    expect(rig.h.server.mcp.sessionCount()).toBe(0);
    await expect(callTool(c, 'describe_rig')).rejects.toThrow();
  });

  it('rejects malformed and oversized bodies', async () => {
    const rig = await mcpRig();
    const { secret } = await createToken(rig.h.server, rig.h.admin.cookie, { role: 'programmer' });
    const auth = { authorization: `Bearer ${secret}` };
    const malformed = await post(rig.baseUrl, auth, '{not json');
    expect(malformed.status).toBe(400);
    const huge = await post(rig.baseUrl, auth, JSON.stringify({ pad: 'x'.repeat(1_200_000) }));
    expect(huge.status).toBe(413);
    const wrongType = await fetch(`${rig.baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'text/plain', accept: ACCEPT },
      body: 'hello',
    });
    expect([400, 415]).toContain(wrongType.status);
  });
});

describe('MCP Origin check', () => {
  it('lets clients without an Origin header through and blocks foreign browser origins', async () => {
    const rig = await mcpRig();
    const { secret } = await createToken(rig.h.server, rig.h.admin.cookie, { role: 'programmer' });
    const auth = { authorization: `Bearer ${secret}` };

    const none = await post(rig.baseUrl, auth, INIT);
    expect(none.status).toBe(200);

    const evil = await post(rig.baseUrl, { ...auth, origin: 'https://evil.example' }, INIT);
    expect(evil.status).toBe(403);
    expect(((await evil.json()) as { error: { message: string } }).error.message).toMatch(
      /mcp\.allowedOrigins/,
    );

    // Same origin as the server itself (an IP or loopback host) is fine.
    const host = new URL(rig.baseUrl).host;
    const own = await post(rig.baseUrl, { ...auth, origin: `http://${host}` }, INIT);
    expect(own.status).toBe(200);

    // A rebound hostname that points at this server is not.
    const rebound = await post(
      rig.baseUrl,
      {
        ...auth,
        origin: 'http://attacker.example:' + new URL(rig.baseUrl).port,
        host: 'attacker.example:1',
      },
      INIT,
    );
    expect(rebound.status).toBe(403);
  });

  it('honours mcp.allowedOrigins', async () => {
    const rig = await mcpRig();
    const { secret } = await createToken(rig.h.server, rig.h.admin.cookie, { role: 'programmer' });
    const auth = { authorization: `Bearer ${secret}`, origin: 'https://claude.example' };
    expect((await post(rig.baseUrl, auth, INIT)).status).toBe(403);
    await rig.h.ok('settings.update', { 'mcp.allowedOrigins': ['https://claude.example'] });
    expect((await post(rig.baseUrl, auth, INIT)).status).toBe(200);
  });
});

describe('MCP enable switch and rate limit', () => {
  it('can be turned off with mcp.enabled', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    await rig.h.ok('settings.update', { 'mcp.enabled': false });
    const res = await post(rig.baseUrl, { authorization: `Bearer ${c.token}` }, INIT);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /turned off/,
    );
    // The REST API is unaffected.
    expect((await rig.h.get('/fixtures')).status).toBe(200);
    await rig.h.ok('settings.update', { 'mcp.enabled': true });
    await connect(rig.baseUrl, c.token);
  });

  it('limits calls per token per minute', async () => {
    const rig = await mcpRig();
    await rig.h.ok('settings.update', { 'mcp.rateLimitPerMinute': 5 });
    const limited = await mcpClient(rig, { role: 'programmer' }, 'chatty');
    const other = await mcpClient(rig, { role: 'programmer' }, 'quiet');
    const results: boolean[] = [];
    for (let i = 0; i < 8; i++) {
      const r = await callTool(limited, 'describe_rig', { detail: 'summary' });
      results.push(!r.isError);
      if (r.isError) {
        expect(textOf(r)).toMatch(/RATE_LIMITED/);
        expect(textOf(r)).toMatch(/5 MCP calls per minute/);
      }
    }
    expect(results.filter(Boolean).length).toBe(5);
    expect(results.slice(5)).toEqual([false, false, false]);
    // Another token has its own budget.
    expect((await callTool(other, 'describe_rig', { detail: 'summary' })).isError).toBeFalsy();
    // The budget refills with time.
    rig.h.clock.now += 61_000;
    expect((await callTool(limited, 'describe_rig', { detail: 'summary' })).isError).toBeFalsy();
  });
});

describe('MCP resources', () => {
  it('lists and reads the Beacon resources', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    await okTool(c, 'create_look', { targets: ['Front wash'], color: 'blue', intensity: 70 });
    await okTool(c, 'record_cue', { cuelist: 'Sunday', createCuelist: true, cueNumber: '5' });

    const { resources } = await c.client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toEqual(
      expect.arrayContaining([
        'beacon://show',
        'beacon://venue',
        'beacon://presets',
        'beacon://groups',
        'beacon://fixtures',
      ]),
    );
    const cuelistUri = uris.find((u) => u.startsWith('beacon://cuelists/'));
    expect(cuelistUri).toBeDefined();
    const { resourceTemplates } = await c.client.listResourceTemplates();
    expect(resourceTemplates[0]?.uriTemplate).toBe('beacon://cuelists/{id}');

    const read = async (uri: string): Promise<unknown> => {
      const res = await c.client.readResource({ uri });
      expect(res.contents[0]?.mimeType).toBe('application/json');
      return JSON.parse((res.contents[0] as { text: string }).text) as unknown;
    };
    expect(await read('beacon://show')).toMatchObject({
      open: true,
      showLocked: false,
      cuesPendingReview: 1,
    });
    expect(await read('beacon://venue')).toMatchObject({
      name: 'Main Sanctuary',
      stage: { widthM: 20, depthM: 12 },
      fixtureCount: 14,
    });
    const groups = (await read('beacon://groups')) as { name: string; fixtureNumbers: number[] }[];
    expect(groups.map((g) => g.name)).toEqual(['Front wash', 'Back wash']);
    expect(groups[0]?.fixtureNumbers).toHaveLength(8);
    const presets = (await read('beacon://presets')) as { name: string }[];
    expect(presets.map((p) => p.name)).toEqual(expect.arrayContaining(['Warm Blue']));
    const fixtures = (await read('beacon://fixtures')) as { number: number }[];
    expect(fixtures).toHaveLength(14);
    const list = (await read(cuelistUri as string)) as { name: string; cues: { number: string }[] };
    expect(list.name).toBe('Sunday');
    expect(list.cues.map((x) => x.number)).toEqual(['5']);

    await expect(c.client.readResource({ uri: 'beacon://nope' })).rejects.toThrow(
      /Unknown resource/,
    );
    await expect(
      c.client.readResource({ uri: 'beacon://cuelists/01a1ec2e-9b93-74c4-a4e2-d5f683e26927' }),
    ).rejects.toThrow(/No cuelist/);
  });

  it('needs show.view', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig, { permissions: ['playback.run'] }, 'no view');
    expect((await c.client.listResources()).resources).toEqual([]);
    await expect(c.client.readResource({ uri: 'beacon://show' })).rejects.toThrow(/show\.view/);
  });
});

describe('MCP prompts', () => {
  it('lists the three prompts and builds them with arguments', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const { prompts } = await c.client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual([
      'build-look-for-song',
      'diagnose-fixtures',
      'service-cuelist-from-order',
    ]);
    const song = await c.client.getPrompt({
      name: 'build-look-for-song',
      arguments: { song: 'Oceans', mood: 'reverent' },
    });
    const text = (song.messages[0]?.content as { text: string }).text;
    expect(text).toContain('Oceans');
    expect(text).toContain('reverent');
    expect(text).toMatch(/describe_rig/);
    expect(text).toMatch(/pending review/);

    const service = await c.client.getPrompt({
      name: 'service-cuelist-from-order',
      arguments: { order: 'Welcome\nWorship\nSermon' },
    });
    expect((service.messages[0]?.content as { text: string }).text).toContain('Sermon');
    const diag = await c.client.getPrompt({ name: 'diagnose-fixtures', arguments: {} });
    expect((diag.messages[0]?.content as { text: string }).text).toMatch(/Do NOT change anything/);

    await expect(
      c.client.getPrompt({ name: 'build-look-for-song', arguments: {} }),
    ).rejects.toThrow(/"song" argument is required/);
    await expect(c.client.getPrompt({ name: 'nope' })).rejects.toThrow(/Unknown prompt/);
  });
});
