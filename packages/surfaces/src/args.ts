import type { BindingArgs } from '@beacon/core';

export type CuelistArgsResolution =
  { ok: true; args: Record<string, unknown> } | { ok: false; cuelistNumber: number };

/**
 * Bindings reference cuelists by NUMBER so one mapping works in every show. Right before a
 * binding's command runs, the dispatcher swaps `cuelistNumber` for the open show's `cuelistId`.
 *
 * `lookup` returns the id of the cuelist with that number, or `undefined` if the open show has
 * none (then the dispatch is dropped: `{ ok: false }`). Args without `cuelistNumber` are
 * returned unchanged (a binding that still carries a `cuelistId` keeps working).
 */
export function resolveCuelistArgs(
  args: BindingArgs,
  lookup: (cuelistNumber: number) => string | undefined,
): CuelistArgsResolution {
  const number = args['cuelistNumber'];
  if (typeof number !== 'number') return { ok: true, args: { ...args } };
  const id = lookup(number);
  if (id === undefined) return { ok: false, cuelistNumber: number };
  const { cuelistNumber: _removed, ...rest } = args;
  return { ok: true, args: { ...rest, cuelistId: id } };
}
