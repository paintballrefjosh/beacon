import { toBeaconError } from '@beacon/core';
import type { BeaconError, LimitHit } from '@beacon/core';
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

/** What limits did to a call, so an AI client can adjust instead of trying again. */
export function limitNote(hits: readonly LimitHit[]): string {
  const percent = (v: number) => `${Math.round(v * 1000) / 10}%`;
  const kept = new Map<string, { hit: LimitHit; fixtures: Set<string> }>();
  for (const hit of hits) {
    const key = `${hit.ruleId}|${hit.outcome}|${hit.attribute}|${hit.allowed}`;
    const entry = kept.get(key) ?? { hit, fixtures: new Set() };
    entry.fixtures.add(hit.fixtureId);
    kept.set(key, entry);
  }
  return [...kept.values()]
    .map(({ hit, fixtures }) => {
      const what = `${hit.attribute}${hit.fixtureId ? ` on ${fixtures.size} fixture(s)` : ''}`;
      const why = `limit "${hit.ruleName}"${hit.notes ? `: ${hit.notes}` : ''}`;
      if (hit.outcome === 'kept') {
        const only =
          hit.constraint === 'presetsOnly'
            ? 'only presets may set it'
            : `${hit.found ?? 'that'} is not allowed${hit.only ? `, only ${hit.only.join(', ')}` : ''}`;
        return `Not changed: ${what} stays as it was, ${only} (${why})`;
      }
      if (hit.asked === undefined || hit.allowed === undefined) {
        return `Past a limit, allowed and logged: ${what} ${hit.found ?? ''} (${why})`;
      }
      return hit.outcome === 'clamped'
        ? `Limited: ${what} was set to ${percent(hit.allowed)} instead of ${percent(hit.asked)} (${why})` +
            (hit.presetId ? '; those fixtures are unlinked from the preset for this' : '')
        : `Past a limit, allowed and logged: ${what} at ${percent(hit.asked)} (${why})`;
    })
    .join('\n');
}

/** A successful result: the text summary, then the data as structured content. */
export function okResult(output: ToolOutput, hits: readonly LimitHit[] = []): CallResult {
  const text = hits.length > 0 ? `${output.text}\n${limitNote(hits)}` : output.text;
  const result: CallResult = { content: [{ type: 'text', text }] };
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
  // A limit says itself what is allowed; it is not about the token's permissions.
  const limited = e.details !== undefined && 'limits' in e.details;
  const hint = limited ? 'Choose a value the limit allows (see beacon://limits).' : HINTS[e.code];
  if (hint) lines.push(hint);
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    // No structuredContent: clients validate it against the tool's outputSchema, which an error
    // does not match. The machine-readable error travels in `_meta`.
    _meta: { 'beacon/error': shape },
    isError: true,
  };
}
