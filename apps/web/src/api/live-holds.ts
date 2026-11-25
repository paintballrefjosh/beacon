import { programmerClear, programmerHighlight, programmerSetAttribute } from '@beacon/core';
import { useCallback, useMemo, useRef } from 'react';
import { liveHeldIds } from '../lib/live-holds.js';
import { remainingProgrammerCalls } from '../lib/programmer-model.js';
import { programmerSetEffect } from './effects-contract.js';
import { useLiveCommand } from './live-command.js';
import { useProgrammer } from './programmer.js';

/**
 * The fixtures Live is holding values on, from the programmer buffer the client already has
 * (nothing is polled). A blind buffer is staged, not on the output, so it holds nothing.
 */
export function useLiveHeldIds(): ReadonlySet<string> {
  const buffer = useProgrammer();
  const values = buffer?.mode === 'blind' ? undefined : buffer?.values;
  return useMemo(() => liveHeldIds(values), [values]);
}

/**
 * Take attributes of some fixtures back from Live. The server only clears the whole programmer,
 * so this clears it and puts everything else back (and the effects and Highlight with it).
 */
export function useLiveRelease(): (
  attributes: readonly string[],
  fixtureIds: readonly string[],
) => Promise<void> {
  const run = useLiveCommand();
  const buffer = useProgrammer();
  const latest = useRef(buffer);
  latest.current = buffer;
  return useCallback(
    async (attributes, fixtureIds) => {
      const now = latest.current;
      if (!now) return;
      const calls = remainingProgrammerCalls(now.values, new Set(attributes), new Set(fixtureIds));
      await run(programmerClear, {});
      await Promise.all(
        calls.map((call) =>
          run(programmerSetAttribute, {
            fixtureIds: call.fixtureIds,
            attribute: call.attribute,
            value: call.value,
          }),
        ),
      );
      // Clear takes the effects with it: put them back.
      await Promise.all(now.effects.map((effect) => run(programmerSetEffect, { effect })));
      if (now.highlight) await run(programmerHighlight, { on: true });
    },
    [run],
  );
}
