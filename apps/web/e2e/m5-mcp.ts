import { BASE } from './m4-seed.js';

/**
 * A minimal MCP client for the e2e specs: Streamable HTTP, JSON-RPC 2.0, authenticated with an
 * API token, the way an AI assistant talks to `POST /mcp`.
 */

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

export class McpClient {
  #id = 0;
  #session: string | null = null;
  constructor(private readonly token: string) {}

  async #post(body: unknown): Promise<{ status: number; message: Record<string, unknown> | null }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
    };
    if (this.#session) headers['mcp-session-id'] = this.#session;
    const response = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    this.#session = response.headers.get('mcp-session-id') ?? this.#session;
    const text = await response.text();
    if (!text) return { status: response.status, message: null };
    // Either a JSON body or an SSE stream whose `data:` lines hold the JSON-RPC message.
    const json = response.headers.get('content-type')?.includes('text/event-stream')
      ? text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .at(-1)
      : text;
    return {
      status: response.status,
      message: json ? (JSON.parse(json) as Record<string, unknown>) : null,
    };
  }

  async request(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const { message } = await this.#post({ jsonrpc: '2.0', id: ++this.#id, method, params });
    if (!message || message['error']) {
      throw new Error(`MCP ${method} failed: ${JSON.stringify(message)}`);
    }
    return (message['result'] ?? {}) as Record<string, unknown>;
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'beacon-e2e', version: '0.0.0' },
    });
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async tools(): Promise<McpTool[]> {
    return ((await this.request('tools/list')) as { tools: McpTool[] }).tools;
  }

  async call(tool: McpTool, args: Record<string, unknown>): Promise<unknown> {
    const result = await this.request('tools/call', { name: tool.name, arguments: args });
    if (result['isError'])
      throw new Error(`MCP tool ${tool.name} failed: ${JSON.stringify(result)}`);
    return result;
  }

  #tools: McpTool[] | null = null;

  /**
   * Call a tool by name with its documented arguments. `tools/list` only locates the tool and
   * checks that it still declares those arguments (`required`).
   */
  async run(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.#tools ??= await this.tools();
    const found = this.#tools.find((candidate) => candidate.name === name);
    if (!found)
      throw new Error(`no MCP tool ${name}: ${this.#tools.map((t) => t.name).join(', ')}`);
    const declared = Object.keys(found.inputSchema?.properties ?? {});
    for (const arg of Object.keys(args)) {
      if (!declared.includes(arg)) throw new Error(`MCP tool ${name} has no argument "${arg}"`);
    }
    return (await this.call(found, args)) as Record<string, unknown>;
  }

  /**
   * What an AI does to record a cue: a look in its blind programmer (every dimmer of the show
   * at `intensity` percent), then `record_cue`. Nothing reaches the DMX output.
   */
  async recordDimmers(
    cuelist: string,
    cueNumber: string,
    name: string,
    intensity: number,
  ): Promise<void> {
    await this.run('create_look', { targets: ['all'], intensity });
    await this.run('record_cue', { cuelist, cueNumber, name, fadeInSec: 0 });
  }
}
