import { BeaconError, issuesFromZod } from '@beacon/core';
import type { CuelistRecord, CueRecord, Permission } from '@beacon/core';
import { z } from 'zod';
import { openProgramReader } from '../commands/program-support.js';
import { objectRoot } from './generated.js';
import type { McpTool, ToolAnnotations, ToolEnv, ToolOutput } from './types.js';

/** What a tool run returns: the text for the model and the data for `structuredContent`. */
export interface ToolRun<O extends z.ZodType> {
  text: string;
  data: z.input<O>;
}

/** What a hand-written tool is made of. Input and output are zod schemas (JSON Schema is derived). */
export interface ToolSpec<I extends z.ZodType, O extends z.ZodType> {
  name: string;
  title: string;
  description: string;
  requires: readonly Permission[];
  input: I;
  /** Shape of `structuredContent`. Checked against the data outside production. */
  output: O;
  /** `readOnly`: changes nothing. `destructive`/`idempotent` default to false. */
  hints?: { readOnly?: boolean; destructive?: boolean; idempotent?: boolean };
  run(input: z.output<I>, env: ToolEnv): Promise<ToolRun<O>> | ToolRun<O>;
}

const validateOutputs = process.env['NODE_ENV'] !== 'production';

/** Build an {@link McpTool} from a spec: validates input, derives schemas and annotations. */
export function defineTool<I extends z.ZodType, O extends z.ZodType>(
  spec: ToolSpec<I, O>,
): McpTool {
  const hints = spec.hints ?? {};
  const readOnly = hints.readOnly ?? false;
  const annotations: ToolAnnotations = {
    title: spec.title,
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && (hints.destructive ?? false),
    idempotentHint: readOnly || (hints.idempotent ?? false),
    openWorldHint: false,
  };
  const inputSchema = objectRoot(
    z.toJSONSchema(spec.input, { io: 'input', unrepresentable: 'any' }),
  );
  const outputSchema = objectRoot(
    z.toJSONSchema(spec.output, { io: 'output', unrepresentable: 'any' }),
  );
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: inputSchema.schema,
    outputSchema: outputSchema.schema,
    annotations,
    requires: spec.requires,
    async call(args, env): Promise<ToolOutput> {
      const parsed = spec.input.safeParse(args ?? {});
      if (!parsed.success) {
        throw BeaconError.validation(
          `Invalid arguments for ${spec.name}`,
          issuesFromZod(parsed.error),
        );
      }
      const result = await spec.run(parsed.data, env);
      if (validateOutputs) {
        const checked = spec.output.safeParse(result.data);
        if (!checked.success) {
          throw new BeaconError('INTERNAL', `Tool ${spec.name} produced invalid structured data`, {
            issues: issuesFromZod(checked.error),
          });
        }
      }
      return { text: result.text, data: result.data as Record<string, unknown> };
    },
  };
}

// ---- looking things up ---------------------------------------------------------------------------

const norm = (s: string): string => s.trim().toLowerCase();

/** The open show's cuelist a caller means: id, number ("2", "cuelist 2"), exact name, or unique part of a name. */
export function findCuelist(env: ToolEnv, ref: string): CuelistRecord {
  const { program } = openProgramReader(env.services);
  const lists = program.cuelists();
  const t = norm(ref);
  const byId = lists.find((l) => l.id === ref.trim());
  if (byId) return byId;
  const num = /^(?:cuelist\s+|list\s+|#)?(\d+)$/.exec(t);
  if (num) {
    const hit = lists.find((l) => l.number === Number(num[1]));
    if (hit) return hit;
  }
  const exact = lists.filter((l) => norm(l.name) === t);
  if (exact.length === 1) return exact[0] as CuelistRecord;
  const partial = lists.filter((l) => norm(l.name).includes(t));
  if (exact.length === 0 && partial.length === 1) return partial[0] as CuelistRecord;
  const names = lists.map((l) => `${l.number} "${l.name}"`).join(', ') || '(none yet)';
  if (exact.length > 1 || partial.length > 1) {
    throw BeaconError.conflict(
      `"${ref}" matches several cuelists. Use the cuelist number. Cuelists: ${names}.`,
    );
  }
  throw BeaconError.notFound(`No cuelist "${ref}". Cuelists: ${names}.`, { cuelist: ref });
}

/** A cue of a cuelist by id, number ("5", "cue 5") or exact name. */
export function findCue(env: ToolEnv, list: CuelistRecord, ref: string): CueRecord {
  const { program } = openProgramReader(env.services);
  const cues = program.cues(list.id);
  const t = norm(ref);
  const byId = cues.find((c) => c.id === ref.trim());
  if (byId) return byId;
  const num = /^(?:cue\s+|q\s*|#)?(\d+(?:\.\d{1,2})?)$/.exec(t);
  if (num) {
    const n = Number(num[1]);
    const hit = cues.find((c) => Number(c.number) === n);
    if (hit) return hit;
  }
  const named = cues.filter((c) => norm(c.name) === t);
  if (named.length === 1) return named[0] as CueRecord;
  throw BeaconError.notFound(
    `No cue "${ref}" in cuelist ${list.number} "${list.name}". Cues: ${
      cues.map((c) => `${c.number}${c.name ? ` "${c.name}"` : ''}`).join(', ') || '(none)'
    }.`,
    { cue: ref },
  );
}

export const pct = (v: number): number => Math.round(v * 100);

/** Percent (0-100) as a normalised value (0..1), clamped. */
export const fromPercent = (p: number): number => Math.max(0, Math.min(1, p / 100));

export const colorInput = z
  .union([
    z.string().min(1).max(60),
    z.object({
      r: z.number().min(0).max(255),
      g: z.number().min(0).max(255),
      b: z.number().min(0).max(255),
    }),
  ])
  .describe(
    'A colour: a name ("warm white", "cool white", "amber", "red", "blue", "congo blue", "lavender", ...), a hex string ("#ff8800") or RGB as {"r":255,"g":128,"b":0} with 0-255 values.',
  );

export const targetsInput = z
  .array(z.string().min(1).max(100))
  .min(1)
  .max(500)
  .describe(
    'What to affect: fixture numbers ("101"), ranges ("101-108"), group names ("Front wash"), fixture names, or "all". Several targets can be combined.',
  );

export const cuelistRef = z
  .string()
  .min(1)
  .max(200)
  .describe('The cuelist: its number (e.g. "2"), its name (e.g. "Sunday Service") or its id.');
