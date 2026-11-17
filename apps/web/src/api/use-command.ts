import type { AnyCommandDefinition, CommandOutput, CommandRawInput } from '@beacon/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { UseMutationResult } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../lib/errors.js';
import { useToast } from '../ui/toast.js';
import { useClient } from './session.js';

export interface CommandMutationOptions<D extends AnyCommandDefinition> {
  /** Query keys to refetch after success. */
  invalidate?: readonly (readonly string[])[];
  /** Show the error as a toast (default true). Turn off to render it inline. */
  toastErrors?: boolean;
  onSuccess?: (output: CommandOutput<D>, input: CommandRawInput<D>) => void;
}

/**
 * A mutation that runs a core command definition through the typed client. Failures are shown
 * as an error toast unless `toastErrors` is false.
 */
export function useCommand<D extends AnyCommandDefinition>(
  def: D,
  options: CommandMutationOptions<D> = {},
): UseMutationResult<CommandOutput<D>, unknown, CommandRawInput<D>> {
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { t } = useTranslation();
  return useMutation<CommandOutput<D>, unknown, CommandRawInput<D>>({
    mutationFn: (input) => client.command(def, input),
    onSuccess: (output, input) => {
      for (const key of options.invalidate ?? []) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      options.onSuccess?.(output, input);
    },
    onError: (error) => {
      if (options.toastErrors !== false) {
        toast.push({ kind: 'error', message: errorMessage(t, error) });
      }
    },
  });
}
