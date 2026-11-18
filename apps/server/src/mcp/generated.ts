import { inputJsonSchema, jsonValueSchema } from '@beacon/core';
import type { AnyCommandDefinition, CommandRegistry, JsonSchema } from '@beacon/core';
import type { ServerContext } from '../services.js';
import { compactJson } from './results.js';
import type { McpTool, ToolAnnotations } from './types.js';

/** The tool name of a command: `cuelist.go` -> `beacon_cuelist_go`. */
export function toolNameFor(commandName: string): string {
  return `beacon_${commandName.replaceAll('.', '_')}`;
}

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** Make sure a JSON Schema has an object at its root (MCP requires it); wrap it otherwise. */
export function objectRoot(schema: JsonSchema): { schema: JsonSchema; wrapped: boolean } {
  if (schema.type === 'object') return { schema, wrapped: false };
  return {
    schema: {
      type: 'object',
      properties: { input: schema },
      required: ['input'],
    },
    wrapped: true,
  };
}

function annotationsFor(def: AnyCommandDefinition): ToolAnnotations {
  return {
    title: def.title,
    readOnlyHint: def.readOnly,
    // `destructiveHint` and `idempotentHint` only mean something for tools that change things.
    destructiveHint: !def.readOnly && def.destructive,
    idempotentHint: def.readOnly || def.idempotent,
    openWorldHint: false,
  };
}

/** The description an AI sees: what the command does, what it needs and what it affects. */
function describe(def: AnyCommandDefinition): string {
  const notes: string[] = [`Requires permission "${def.permission}".`];
  if (def.undoable) notes.push('Undoable (use the undo tool to reverse it).');
  if (def.liveOutput) {
    notes.push(
      'Affects live output or playback: refused while Show Lock is on, and use with care during a service.',
    );
  } else if (def.showEdit) {
    notes.push('Edits the show: refused while Show Lock is on.');
  }
  if (def.destructive) notes.push('Destructive: deletes or overwrites data.');
  return `${def.title}. ${def.description}\n\n${notes.join(' ')}`;
}

/** Remove the fields a command declares as secret from an output before it leaves Beacon. */
function redact(def: AnyCommandDefinition, output: unknown): unknown {
  if (def.secretOutputs.length === 0 || typeof output !== 'object' || output === null) {
    return output;
  }
  const copy: Record<string, unknown> = { ...(output as Record<string, unknown>) };
  for (const field of def.secretOutputs) if (field in copy) copy[field] = '[redacted]';
  return copy;
}

function toolFor(def: AnyCommandDefinition): McpTool {
  const name = toolNameFor(def.name);
  if (!TOOL_NAME.test(name)) throw new Error(`MCP tool name "${name}" is not valid`);
  const { schema, wrapped } = objectRoot(inputJsonSchema(def));
  return {
    name,
    title: def.title,
    description: describe(def),
    inputSchema: schema,
    annotations: annotationsFor(def),
    requires: [def.permission],
    async call(args, env) {
      const input = wrapped ? (args as { input?: unknown } | undefined)?.input : (args ?? {});
      const { output, summary } = await env.runWithSummary(def.name, input);
      const safe = redact(def, output);
      // Structured content must be a JSON object: wrap anything else.
      const json: unknown = jsonValueSchema.safeParse(safe).success ? safe : null;
      const data =
        typeof json === 'object' && json !== null && !Array.isArray(json)
          ? (json as Record<string, unknown>)
          : { result: json };
      return {
        text: `${summary ?? `${def.title}: done.`}\n${compactJson(data)}`,
        data,
      };
    },
  };
}

/**
 * One tool per registry command that is not marked `mcp: false` (SPEC §11.2). Whether a given
 * token sees a tool is decided per request from its permissions (`requires`).
 */
export function generatedTools(registry: CommandRegistry<ServerContext>): McpTool[] {
  return registry
    .list()
    .filter((def) => def.mcp)
    .map(toolFor);
}
