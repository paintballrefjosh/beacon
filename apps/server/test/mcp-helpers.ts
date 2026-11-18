import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CueRecord, Fixture, Group, Preset } from '@beacon/core';
import { onDispose, createToken } from './helpers.js';
import { addFixtures, harness, movingHead, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import type { FakeEngine } from '../src/engine/fake-engine.js';

export interface McpRig {
  h: Harness;
  baseUrl: string;
  /** The 8ch RGBW pars 101-108 (front wash) and 201-204 (back wash), and moving heads 301-302. */
  front: Fixture[];
  back: Fixture[];
  heads: Fixture[];
  groups: { front: Group; back: Group };
  presets: { warmBlue: Preset; pulpit: Preset };
  engine: FakeEngine;
  /** DMX value (0..255) of universe 1, 0-based channel index. */
  dmx(channel: number): number;
  /** The whole universe 1 as a plain array (to compare before/after). */
  universe(): number[];
}

/**
 * A listening server with an open show: 8 RGBW pars as "Front wash" (downstage, spread across
 * the stage), 4 as "Back wash" (upstage, high) and 2 moving heads at stage left and right.
 */
export async function mcpRig(options: Parameters<typeof harness>[0] = {}): Promise<McpRig> {
  const h = await harness({
    ...options,
    server: { host: '127.0.0.1', port: 0, ...options.server },
  });
  const baseUrl = await h.server.listen();

  const frontFixtures = await addFixtures(
    h,
    rgbwPar(),
    {
      count: 8,
      startNumber: 101,
      name: 'Front {n}',
      universe: 1,
      startAddress: 1,
      position: { x: -7, y: 1, z: 4 },
      spacing: { x: 2, y: 0, z: 0 },
    },
    1,
  );
  // A second profile for the back wash so types differ.
  const backFixtures = await addFixtures(
    h,
    rgbwPar({ model: 'Back Par', shortName: 'BPar' }),
    {
      count: 4,
      startNumber: 201,
      name: 'Back {n}',
      universe: 1,
      startAddress: 65,
      position: { x: -3, y: 10, z: 5 },
      spacing: { x: 2, y: 0, z: 0 },
    },
    1,
  );
  const headFixtures = await addFixtures(
    h,
    movingHead(),
    {
      count: 2,
      startNumber: 301,
      name: 'Head {n}',
      universe: 1,
      startAddress: 129,
      position: { x: 8, y: 6, z: 5 },
      spacing: { x: -16, y: 0, z: 0 },
    },
    0,
  );

  const front = await h.ok<Group>('group.create', {
    name: 'Front wash',
    fixtureIds: frontFixtures.map((f) => f.id),
  });
  const back = await h.ok<Group>('group.create', {
    name: 'Back wash',
    fixtureIds: backFixtures.map((f) => f.id),
  });

  const warmBlue = (
    await h.ok<{ preset: Preset }>('preset.record', {
      category: 'Color',
      name: 'Warm Blue',
      values: {
        byProfile: {
          [frontFixtures[0]?.profileId as string]: {
            Color: { kind: 'color', color: { r: 0.02, g: 0.1, b: 1, whiteBoost: false } },
          },
        },
      },
    })
  ).preset;
  const pulpit = (
    await h.ok<{ preset: Preset }>('preset.record', {
      category: 'Position',
      name: 'Pulpit Focus',
      values: {
        byFixture: Object.fromEntries(
          headFixtures.map((f) => [
            f.id,
            { Pan: { kind: 'raw', value: 0.25 }, Tilt: { kind: 'raw', value: 0.6 } },
          ]),
        ),
      },
    })
  ).preset;

  const engine = h.server.services.engine as unknown as FakeEngine;
  return {
    h,
    baseUrl,
    front: frontFixtures,
    back: backFixtures,
    heads: headFixtures,
    groups: { front, back },
    presets: { warmBlue, pulpit },
    engine,
    dmx: (channel) => engine.getUniverse(1)[channel] as number,
    universe: () => [...engine.getUniverse(1)],
  };
}

export interface McpConnection {
  client: Client;
  transport: StreamableHTTPClientTransport;
  close(): Promise<void>;
}

/** Connect the official MCP SDK client over Streamable HTTP with a bearer token. */
export async function connect(
  baseUrl: string,
  token: string,
  headers: Record<string, string> = {},
): Promise<McpConnection> {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
  });
  const client = new Client({ name: 'beacon-test', version: '0.0.0' });
  await client.connect(transport);
  const connection: McpConnection = {
    client,
    transport,
    async close() {
      await client.close();
    },
  };
  onDispose(() => client.close());
  return connection;
}

/** A token for `role` (or a custom permission list) and a connected client. */
export async function mcpClient(
  rig: McpRig,
  access: { role?: 'operator' | 'programmer' | 'admin'; permissions?: string[] } = {
    role: 'programmer',
  },
  name = 'AI assistant',
): Promise<McpConnection & { token: string; tokenId: string }> {
  const { secret, id } = await createToken(rig.h.server, rig.h.admin.cookie, { name, ...access });
  const connection = await connect(rig.baseUrl, secret);
  return { ...connection, token: secret, tokenId: id };
}

export interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** Call a tool and return the raw result. */
export async function callTool(
  conn: { client: Client },
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult> {
  return (await conn.client.callTool({ name, arguments: args })) as unknown as ToolResult;
}

/** The text of a tool result. */
export const textOf = (result: ToolResult): string =>
  result.content.map((c) => c.text ?? '').join('\n');

/** Call a tool, expect success and return its structured content. */
export async function okTool<T = Record<string, unknown>>(
  conn: { client: Client },
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ data: T; text: string }> {
  const result = await callTool(conn, name, args);
  if (result.isError) throw new Error(`${name} failed: ${textOf(result)}`);
  return { data: result.structuredContent as T, text: textOf(result) };
}

/** A cue of the open show by cuelist id and number, straight from the REST API. */
export async function cueByNumber(
  rig: McpRig,
  cuelistId: string,
  number: string,
): Promise<CueRecord | undefined> {
  const cues = (await rig.h.get<CueRecord[]>(`/cuelists/${cuelistId}/cues`)).body;
  return cues.find((c) => c.number === number);
}
