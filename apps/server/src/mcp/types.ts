import type { Actor, CommandRegistry, JsonSchema, Permission } from '@beacon/core';
import type { ServerContext, Services } from '../services.js';

/** The MCP tool annotations Beacon sets (all tools are closed-world: they only touch Beacon). */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: false;
}

/** What a tool returns: a short human-readable summary plus optional structured data. */
export interface ToolOutput {
  /** Concise, LLM-friendly text. Always sent as the first content block. */
  text: string;
  /** Sent as `structuredContent` (an object). */
  data?: Record<string, unknown>;
}

/** What a tool run gets: the caller and ways to act as them. */
export interface ToolEnv {
  services: Services;
  registry: CommandRegistry<ServerContext>;
  /** The calling token as an actor with `via: 'mcp'`. */
  actor: Actor;
  /** Correlation id of the JSON-RPC request. */
  requestId: string;
  /**
   * Run a registry command as the caller (permissions, Show Lock, validation, audit, rate limit
   * and undo all apply). Throws `BeaconError`.
   */
  run<T = unknown>(name: string, input: unknown): Promise<T>;
  /** Like `run`, but also returns the summary the handler recorded for the undo history. */
  runWithSummary<T = unknown>(
    name: string,
    input: unknown,
  ): Promise<{ output: T; summary: string | undefined }>;
}

export interface McpTool {
  /** Tool name: `[a-zA-Z0-9_-]{1,64}`. */
  name: string;
  title: string;
  description: string;
  /** JSON Schema (draft 2020-12) with an object at the root. */
  inputSchema: JsonSchema;
  /** Only high-level tools declare one (their data shape is hand-written). */
  outputSchema?: JsonSchema;
  annotations: ToolAnnotations;
  /** The caller must hold all of these for the tool to be listed and callable. */
  requires: readonly Permission[];
  call(args: unknown, env: ToolEnv): Promise<ToolOutput>;
}
