import { issuesFromZod, outputConfigSchema } from '@beacon/core';
import type { ErrorIssue, OutputConfig, OutputTarget, UniverseOutput } from '@beacon/core';

export type OutputProtocol = 'sacn' | 'artnet';

/** Validation problems keyed by their dotted path (`universes.0.outputs.1.unicastAddresses`). */
export type IssueMap = ReadonlyMap<string, readonly string[]>;

export function issuePathKey(path: readonly (string | number)[]): string {
  return path.join('.');
}

export function issuesByPath(issues: readonly ErrorIssue[]): IssueMap {
  const map = new Map<string, string[]>();
  for (const issue of issues) {
    const key = issuePathKey(issue.path);
    map.set(key, [...(map.get(key) ?? []), issue.message]);
  }
  return map;
}

/** The messages for exactly this path, joined; `undefined` when there are none. */
export function errorsAt(map: IssueMap, ...path: (string | number)[]): string | undefined {
  const messages = map.get(issuePathKey(path));
  return messages && messages.length > 0 ? messages.join(' ') : undefined;
}

/**
 * One line per issue for the summary banner, e.g. "Universe 3, output 2: unicast mode needs at
 * least one unicast address". Issues at the top level carry the message only.
 */
export function describeIssues(
  config: OutputConfig,
  issues: readonly ErrorIssue[],
  labels: { universe(n: number): string; output(n: number): string },
): string[] {
  return issues.map((issue) => {
    const [root, universeIndex, , outputIndex] = issue.path;
    if (root !== 'universes' || typeof universeIndex !== 'number') return issue.message;
    const universe = config.universes[universeIndex]?.universe ?? universeIndex + 1;
    const parts = [labels.universe(universe)];
    if (issue.path[2] === 'outputs' && typeof outputIndex === 'number') {
      parts.push(labels.output(outputIndex + 1));
    }
    return `${parts.join(', ')}: ${issue.message}`;
  });
}

/** Validate a draft with the same schema the server uses. */
export function validateDraft(config: OutputConfig): ErrorIssue[] {
  const result = outputConfigSchema.safeParse(config);
  return result.success ? [] : issuesFromZod(result.error);
}

export function newOutput(protocol: OutputProtocol, previous?: OutputTarget): OutputTarget {
  const nic = previous && 'interface' in previous ? previous.interface : undefined;
  const base = nic ? { interface: nic } : {};
  return protocol === 'sacn'
    ? {
        protocol: 'sacn',
        mode: 'multicast',
        unicastAddresses: [],
        priority: 100,
        sync: false,
        previewData: false,
        sourceName: 'Beacon',
        ...base,
      }
    : {
        protocol: 'artnet',
        mode: 'broadcast',
        unicastAddresses: [],
        broadcast: false,
        sync: false,
        ...base,
      };
}

export function newUniverse(universe: number, protocol: OutputProtocol = 'sacn'): UniverseOutput {
  return { universe, enabled: true, keepAlive: true, outputs: [newOutput(protocol)] };
}

/** The lowest universe number not yet configured. */
export function nextFreeUniverse(config: OutputConfig): number {
  const used = new Set(config.universes.map((entry) => entry.universe));
  let candidate = 1;
  while (used.has(candidate)) candidate++;
  return candidate;
}

/** Split `"192.168.1.5, 192.168.1.6"` into addresses. */
export function parseAddresses(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function formatAddresses(addresses: readonly string[]): string {
  return addresses.join(', ');
}

/** One line describing a universe's outputs, for the collapsed row. */
export function summarizeOutputs(outputs: readonly OutputTarget[]): string {
  if (outputs.length === 0) return '—';
  return outputs
    .map((output) => {
      if (output.protocol === 'enttec') return `Enttec ${output.devicePath}`;
      const name = output.protocol === 'sacn' ? 'sACN' : 'Art-Net';
      const target =
        output.mode === 'unicast' ? output.unicastAddresses.join(', ') || '?' : output.mode;
      return `${name} ${target}`;
    })
    .join(' · ');
}

export function sameConfig(a: OutputConfig, b: OutputConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
