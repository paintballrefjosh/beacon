import { toBeaconError } from '@beacon/core';
import type { BeaconError } from '@beacon/core';
import type { ToolOutput } from './types.js';

/** What a `tools/call` returns (the part of the MCP result Beacon uses). */
export interface CallResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** Hints that tell an AI what to do about an error, per Beacon error code. */
const HINTS: Partial<Record<BeaconError['code'], string>> = {
  SHOW_LOCKED:
    'Show Lock is on: a person has locked the show (usually during a service), so AI clients ' +
    'cannot change live output or edit the show. Stop and tell the user; only a person can turn ' +
    'Show Lock off, in the Beacon UI.',
  FORBIDDEN:
    'This API token does not have the permission needed. Do not retry; tell the user which ' +
    'action was refused so they can change the token in Beacon (Admin > API tokens).',
  RATE_LIMITED: 'Too many calls in a short time. Wait a moment before the next call.',
  NOT_FOUND:
    'Nothing matches that id, number or name. Use describe_rig, list_cuelists or get_cuelist to ' +
    'look up the right one.',
  CONFLICT: 'The request conflicts with the current state of the show; read the message.',
};

/** Compact JSON, cut at `limit` characters. */
export function compactJson(value: unknown, limit = 6000): string {
  const text = JSON.stringify(value);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}... (truncated, ${text.length} characters; see structuredContent)`;
}

/** A successful result: the text summary, then the data as structured content. */
export function okResult(output: ToolOutput): CallResult {
  const result: CallResult = { content: [{ type: 'text', text: output.text }] };
  if (output.data) result.structuredContent = output.data;
  return result;
}

/**
 * A failed tool call. MCP separates protocol errors from tool errors: a command that is
 * refused or fails is a normal result with `isError: true` that the model can read and react
 * to, carrying Beacon's own error code and message.
 */
export function errorResult(error: unknown): CallResult {
  const e = toBeaconError(error);
  const shape = e.toJSON();
  const lines = [`Error ${e.code}: ${e.message}`];
  for (const issue of e.issues ?? []) {
    const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    lines.push(`  - ${where}${issue.message}`);
  }
  const hint = HINTS[e.code];
  if (hint) lines.push(hint);
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    // No structuredContent: clients validate it against the tool's outputSchema, which an error
    // does not match. The machine-readable error travels in `_meta`.
    _meta: { 'beacon/error': shape },
    isError: true,
  };
}
