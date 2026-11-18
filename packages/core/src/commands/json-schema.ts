import { z } from 'zod';
import type { AnyCommandDefinition } from './define.js';
import { COMMAND_CATEGORIES } from './define.js';
import { permissionSchema } from '../permissions.js';

export type JsonSchema = z.core.JSONSchema.BaseSchema;

/** JSON Schema (draft 2020-12, as used by OpenAPI 3.1 and MCP) for a command's input. */
export function inputJsonSchema(def: AnyCommandDefinition): JsonSchema {
  return z.toJSONSchema(def.input, { io: 'input', unrepresentable: 'any' });
}

/** JSON Schema for a command's output. */
export function outputJsonSchema(def: AnyCommandDefinition): JsonSchema {
  return z.toJSONSchema(def.output, { io: 'output', unrepresentable: 'any' });
}

/** Public, serialisable description of a command (the `GET /commands` item). */
export const commandDescriptorSchema = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string(),
  category: z.enum(COMMAND_CATEGORIES),
  permission: permissionSchema,
  undoable: z.boolean(),
  liveOutput: z.boolean(),
  showEdit: z.boolean(),
  showLockExempt: z.boolean(),
  secretInputs: z.array(z.string()),
  secretOutputs: z.array(z.string()),
  /** Offered to MCP clients as a generated tool. */
  mcp: z.boolean(),
  readOnly: z.boolean(),
  destructive: z.boolean(),
  idempotent: z.boolean(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
});
export type CommandDescriptor = z.infer<typeof commandDescriptorSchema>;

export function describeCommand(def: AnyCommandDefinition): CommandDescriptor {
  return {
    name: def.name,
    title: def.title,
    description: def.description,
    category: def.category,
    permission: def.permission,
    undoable: def.undoable,
    liveOutput: def.liveOutput,
    showEdit: def.showEdit,
    showLockExempt: def.showLockExempt,
    secretInputs: [...def.secretInputs],
    secretOutputs: [...def.secretOutputs],
    mcp: def.mcp,
    readOnly: def.readOnly,
    destructive: def.destructive,
    idempotent: def.idempotent,
    inputSchema: inputJsonSchema(def),
    outputSchema: outputJsonSchema(def),
  };
}
