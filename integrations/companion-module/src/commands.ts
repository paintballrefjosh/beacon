import { ALL_COMMAND_DEFINITIONS, DEFAULT_ROLE_PERMISSIONS, describeCommand } from '@beacon/core';
import type { CommandDescriptor } from '@beacon/core';

export interface CommandChoice {
  id: string;
  label: string;
}

/** `{a, b?}` from a command's input JSON Schema, so the "Run command" list shows what to pass. */
export function argsHint(inputSchema: Record<string, unknown>): string {
  const properties = inputSchema['properties'];
  if (typeof properties !== 'object' || properties === null) return '{}';
  const required = Array.isArray(inputSchema['required'])
    ? (inputSchema['required'] as unknown[])
    : [];
  const keys = Object.keys(properties).map((key) => (required.includes(key) ? key : `${key}?`));
  return `{${keys.join(', ')}}`;
}

let builtIn: CommandDescriptor[] | undefined;

/**
 * The commands shipped in `@beacon/core` that an Operator may run: the list shown before the
 * server's own list (which can include newer commands) is loaded.
 */
export function builtInCommands(): CommandDescriptor[] {
  builtIn ??= ALL_COMMAND_DEFINITIONS.filter((def) =>
    (DEFAULT_ROLE_PERMISSIONS.operator as readonly string[]).includes(def.permission),
  ).map((def) => describeCommand(def));
  return builtIn;
}

/** Can a token holding `permissions` run `descriptor`? (`show.manage` implies `show.open`.) */
export function mayRun(descriptor: CommandDescriptor, permissions: readonly string[]): boolean {
  return (
    permissions.includes(descriptor.permission) ||
    (descriptor.permission === 'show.open' && permissions.includes('show.manage'))
  );
}

/** Dropdown choices of the commands this token may run, sorted by name. */
export function commandChoices(
  descriptors: readonly CommandDescriptor[],
  permissions: readonly string[],
): CommandChoice[] {
  return descriptors
    .filter((d) => mayRun(d, permissions))
    .map((d) => ({
      id: d.name,
      label: `${d.name}: ${d.title} ${argsHint(d.inputSchema)}`,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}
