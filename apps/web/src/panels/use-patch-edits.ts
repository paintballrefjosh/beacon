import { fixturePatch, fixtureUnpatch, fixtureUpdate } from '@beacon/core';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import { formatAddress, parseAddressInput } from '../lib/patch-rows.js';
import type { PatchRow } from '../lib/patch-rows.js';
import type { EditField, EditResult } from './patch-table.js';

/** The row a field edit applies to: just what the edit needs to know about the fixture. */
export type EditableRow = Pick<PatchRow, 'id' | 'universe'>;

/**
 * Apply one typed edit (name, number or address) to a fixture, the way the Patch table cells do.
 * Shared by the table, the universe grid (drag to a new address) and the Fixture Details panel.
 * Resolves to a result instead of throwing, so a field can show its own error.
 */
export function usePatchEdits() {
  const { t } = useTranslation();
  const run = useRigRun();

  const edit = useCallback(
    async (
      row: EditableRow,
      field: EditField,
      text: string,
      force: boolean,
    ): Promise<EditResult> => {
      const fail = (message: string): EditResult => ({
        ok: false,
        message,
        details: [],
        canForce: false,
      });
      try {
        if (field === 'name') {
          const name = text.trim();
          if (!name) return fail(t('patch.nameRequired'));
          await run(fixtureUpdate, { updates: [{ id: row.id, name }] });
        } else if (field === 'number') {
          const value = text.trim();
          const number = Number(value);
          if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < 1) {
            return fail(t('patch.numberInvalid'));
          }
          await run(fixtureUpdate, { updates: [{ id: row.id, number }] });
        } else {
          const parsed = parseAddressInput(text, row.universe);
          if (parsed.kind === 'error') return fail(t(`patch.addressError.${parsed.reason}`));
          if (parsed.kind === 'unpatch') {
            await run(fixtureUnpatch, { ids: [row.id] });
          } else {
            await run(fixturePatch, {
              assignments: [{ id: row.id, universe: parsed.universe, address: parsed.address }],
              allowOverlap: force,
            });
          }
        }
        return { ok: true };
      } catch (error) {
        const described = describeError(t, error);
        return {
          ok: false,
          message: described.message,
          details: described.details,
          canForce: field === 'address' && described.overlaps !== null,
        };
      }
    },
    [run, t],
  );

  /** A fixture dragged to a new start address: `null` when applied, else the refusal text. */
  const move = useCallback(
    async (row: EditableRow, universe: number, address: number): Promise<string | null> => {
      const result = await edit(row, 'address', formatAddress(universe, address), false);
      if (result.ok) return null;
      return [result.message, ...result.details].join(' ');
    },
    [edit],
  );

  return { edit, move };
}
