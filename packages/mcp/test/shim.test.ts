import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { Bridge } from '../src/bridge.js';
import { mcpEndpoint, parseArgs } from '../src/cli.js';
import { disposeAll, onDispose, startBeacon } from './harness.js';

afterEach(disposeAll);

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

describe('command line', () => {
  it('builds the MCP endpoint from a plain address', () => {
    expect(mcpEndpoint('beacon.local:3000').href).toBe('http://beacon.local:3000/mcp');
    expect(mcpEndpoint('http://10.0.0.5:3000').href).toBe('http://10.0.0.5:3000/mcp');
    expect(mcpEndpoint('https://beacon.example/mcp').href).toBe('https://beacon.example/mcp');
    expect(() => mcpEndpoint('ftp://x')).toThrow(/http/);
  });

  it('reads the url and token from flags or the environment', () => {
    expect(parseArgs(['--url', 'localhost:4000', '--token', 'bcn_abc'], {})).toMatchObject({
      kind: 'run',
      config: { token: 'bcn_abc', url: { href: 'http://localhost:4000/mcp' } },
    });
    expect(parseArgs(['--url=h:1', '--token=bcn_x'], {})).toMatchObject({
      kind: 'run',
      config: { token: 'bcn_x' },
    });
    expect(parseArgs([], { BEACON_URL: 'http://b:3000', BEACON_TOKEN: 'bcn_env' })).toMatchObject({
      kind: 'run',
      config: { token: 'bcn_env', url: { href: 'http://b:3000/mcp' } },
    });
    // Flags win over the environment, and the default URL is the local Beacon.
    expect(parseArgs(['--token', 'bcn_flag'], { BEACON_TOKEN: 'bcn_env' })).toMatchObject({
      config: { token: 'bcn_flag', url: { href: 'http://localhost:3000/mcp' } },
    });
  });

  it('reports problems without echoing the token', () => {
    const missing = parseArgs([], {});
    expect(missing).toMatchObject({ kind: 'error' });
    expect((missing as { message: string }).message).toMatch(/BEACON_TOKEN/);
    const unknown = parseArgs(['--token=bcn_secret', '--bogus'], {});
    expect(unknown).toMatchObject({ kind: 'error' });
    expect(JSON.stringify(unknown)).not.toContain('bcn_secret');
    expect(parseArgs(['--token=bcn_secret', '--url=ftp://x'], {})).toMatchObject({ kind: 'error' });
    expect(parseArgs(['--url'], {})).toMatchObject({ kind: 'error' });
    expect(parseArgs(['--help'], {})).toEqual({ kind: 'help' });
  });
});

describe('bridge (in process)', () => {
  async function bridged(logs: string[], token?: string) {
    const beacon = await startBeacon();
    const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
    const bridge = new Bridge({
      url: mcpEndpoint(beacon.baseUrl),
      token: token ?? beacon.token,
      local: bridgeSide,
      log: (m) => logs.push(m),
      maxStreamRetries: 1,
    });
    await bridge.start();
    onDispose(() => bridge.close());
    const client = new Client({ name: 'shim-test', version: '0' });
    await client.connect(clientSide);
    onDispose(() => client.close());
    return { beacon, bridge, client };
  }

  it('forwards the protocol both ways: tools, resources, prompts', async () => {
    const logs: string[] = [];
    const { client, beacon } = await bridged(logs);
    expect(client.getServerVersion()?.name).toBe('beacon');
    expect(client.getInstructions()).toMatch(/BLIND/);
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['describe_rig', 'create_look', 'record_cue']));
    const ping = (await client.callTool({
      name: 'beacon_system_ping',
      arguments: {},
    })) as ToolResult;
    expect(ping.structuredContent).toMatchObject({ pong: true });
    expect((await client.listResources()).resources.length).toBeGreaterThan(3);
    expect((await client.listPrompts()).prompts).toHaveLength(3);
    expect(beacon.server.mcp.sessionCount()).toBe(1);
    expect(logs.join('\n')).not.toContain(beacon.token);
  });

  it('starts a new session when Beacon restarted or expired the old one', async () => {
    const logs: string[] = [];
    const { client, beacon } = await bridged(logs);
    await client.listTools();
    await beacon.server.mcp.closeAll();
    expect(beacon.server.mcp.sessionCount()).toBe(0);

    // The client notices nothing: the shim re-initializes and retries the request.
    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThan(20);
    expect(beacon.server.mcp.sessionCount()).toBe(1);
    const ping = (await client.callTool({
      name: 'beacon_system_ping',
      arguments: {},
    })) as ToolResult;
    expect(ping.isError).toBeFalsy();
    expect(logs.some((l) => /new one/.test(l))).toBe(true);
  });

  it('turns a bad token into a helpful error and never prints it', async () => {
    const logs: string[] = [];
    const bad = 'bcn_definitely-not-a-valid-token';
    const beacon = await startBeacon();
    const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
    const bridge = new Bridge({
      url: mcpEndpoint(beacon.baseUrl),
      token: bad,
      local: bridgeSide,
      log: (m) => logs.push(m),
    });
    await bridge.start();
    onDispose(() => bridge.close());
    const client = new Client({ name: 'shim-test', version: '0' });
    onDispose(() => client.close());
    await expect(client.connect(clientSide)).rejects.toThrow(/API token/);
    expect(logs.join('\n')).not.toContain(bad);
    expect(logs.join('\n')).toMatch(/Could not reach Beacon/);
  });

  it('shuts down when the client leaves and ends the Beacon session', async () => {
    const logs: string[] = [];
    const { client, bridge, beacon } = await bridged(logs);
    await client.listTools();
    expect(beacon.server.mcp.sessionCount()).toBe(1);
    await client.close();
    await bridge.whenClosed();
    expect(beacon.server.mcp.sessionCount()).toBe(0);
  });
});

describe('beacon-mcp executable', () => {
  it('speaks stdio to an MCP client and builds a look in blind against a live Beacon', async () => {
    const beacon = await startBeacon();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'src/main.ts', '--url', beacon.baseUrl],
      cwd: PACKAGE_DIR,
      // The token travels in the environment, not on the command line.
      env: { ...(process.env as Record<string, string>), BEACON_TOKEN: beacon.token },
      stderr: 'pipe',
    });
    const stderr: string[] = [];
    transport.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
    const client = new Client({ name: 'stdio-test', version: '0' });
    await client.connect(transport);
    onDispose(() => client.close());

    expect(client.getServerVersion()?.name).toBe('beacon');
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('describe_rig');
    const rig = (await client.callTool({ name: 'describe_rig', arguments: {} })) as ToolResult;
    expect(rig.isError).toBeFalsy();
    expect(rig.content[0]?.text).toMatch(/fixtures/);
    const rdm = (await client.callTool({ name: 'rdm_status', arguments: {} })) as ToolResult;
    expect(rdm.content[0]?.text).toMatch(/RDM not available yet/);
    expect(stderr.join('')).not.toContain(beacon.token);
    await client.close();
  });

  it('prints usage and exits with an error without a token', async () => {
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
      cwd: PACKAGE_DIR,
      encoding: 'utf8',
      env: { ...process.env, BEACON_TOKEN: '', BEACON_URL: '' },
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/no API token/);
    expect(run.stderr).toMatch(/Usage:/);
    expect(run.stdout).toBe('');
  });
});
