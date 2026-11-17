import type { AnyCommandDefinition, CommandOutput, CommandRawInput } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { queryKeys } from '../lib/changes.js';
import { useToast } from '../ui/toast.js';
import { useClient } from './session.js';

/**
 * Run a rig command (profiles, fixtures, patch, undo) and wait until the cached lists have been
 * refetched, so tables never flash stale values after an edit. Errors propagate to the caller,
 * which shows them where they belong (inline next to the control, not as a toast). Non-fatal
 * `warnings` in the output become warning toasts.
 */
export function useRigRun() {
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { t } = useTranslation();
  return useCallback(
    async <D extends AnyCommandDefinition>(
      def: D,
      input: CommandRawInput<D>,
    ): Promise<CommandOutput<D>> => {
      const output = await client.command(def, input);
      await Promise.all(
        [queryKeys.profiles, queryKeys.fixtures, queryKeys.patch, queryKeys.history].map((key) =>
          queryClient.invalidateQueries({ queryKey: key }),
        ),
      );
      const warnings = (output as { warnings?: unknown }).warnings;
      if (Array.isArray(warnings)) {
        const lines = warnings.filter((w): w is string => typeof w === 'string');
        if (lines.length > 0) {
          const extra = lines.length > 3 ? ` ${t('rig.andMore', { count: lines.length - 3 })}` : '';
          toast.push({
            kind: 'warning',
            message: `${lines.slice(0, 3).join(' ')}${extra}`,
            durationMs: 10_000,
          });
        }
      }
      return output;
    },
    [client, queryClient, toast, t],
  );
}
