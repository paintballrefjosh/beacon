import type { AnyCommandDefinition, CommandOutput, CommandRawInput } from '@beacon/core';
import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../lib/errors.js';
import { unlinkNote } from '../lib/unlink-note.js';
import { useToast } from '../ui/toast.js';
import { useClient } from './session.js';

/** The same failure is toasted at most this often (a fader sends ~30 commands a second). */
const TOAST_DEDUPE_MS = 4000;

/**
 * Run a live command (programmer edits, playback, masters): no cache invalidation, failures
 * become an error toast (identical ones are shown once every few seconds) and resolve to
 * `undefined`. Use it for high-rate controls; data edits go through `useProgramRun`.
 */
export function useLiveCommand() {
  const client = useClient();
  const toast = useToast();
  const { t } = useTranslation();
  const lastToast = useRef(new Map<string, number>());
  return useCallback(
    async <D extends AnyCommandDefinition>(
      def: D,
      input: CommandRawInput<D>,
    ): Promise<CommandOutput<D> | undefined> => {
      try {
        const output = await client.command(def, input);
        const note = unlinkNote(t, output);
        if (note) toast.push({ message: note });
        return output;
      } catch (error) {
        const message = errorMessage(t, error);
        const now = Date.now();
        if (now - (lastToast.current.get(message) ?? 0) > TOAST_DEDUPE_MS) {
          lastToast.current.set(message, now);
          toast.push({ kind: 'error', message });
        }
        return undefined;
      }
    },
    [client, toast, t],
  );
}

export type LiveCommand = ReturnType<typeof useLiveCommand>;
