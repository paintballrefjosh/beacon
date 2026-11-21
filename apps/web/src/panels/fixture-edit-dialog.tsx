import { fixturePatch, fixtureUnpatch, fixtureUpdate } from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import type { DescribedError } from '../lib/command-errors.js';
import { rangeText } from '../lib/patch-universe.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import dialog from '../ui/dialog.module.css';
import styles from './patch-dialogs.module.css';
import { RigError } from './rig-error.js';

type Run = ReturnType<typeof useRigRun>;

export interface ModeChoice {
  id: string;
  name: string;
  footprint: number;
}

export interface FixtureEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The fixture to edit; the dialog starts from its current values each time it opens. */
  row: PatchRow | null;
  /** The modes of the fixture's profile. */
  modes: readonly ModeChoice[];
  run: Run;
}

const wholeNumber = (text: string): number | null => {
  const value = text.trim();
  return /^\d{1,6}$/.test(value) ? Number(value) : null;
};

/**
 * Edit one fixture in a form: number, name, mode and where it is patched. The same changes can
 * be typed into the table cells; this is the discoverable way (and the only one for the mode).
 * An overlap is explained with the offer to double-patch on purpose, as in the table.
 */
export function FixtureEditDialog({ open, onOpenChange, row, modes, run }: FixtureEditDialogProps) {
  const { t } = useTranslation();
  const [number, setNumber] = useState('');
  const [name, setName] = useState('');
  const [modeId, setModeId] = useState('');
  const [universe, setUniverse] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !row) return;
    setNumber(String(row.number));
    setName(row.name);
    setModeId(row.modeId);
    setUniverse(row.universe === null ? '' : String(row.universe));
    setAddress(row.address === null ? '' : String(row.address));
    setError(null);
    setProblem(null);
    // Start over only when the dialog opens for a fixture.
  }, [open, row?.id]);

  if (!row) return null;

  const mode = modes.find((m) => m.id === modeId);
  const footprint = mode?.footprint ?? row.footprint;
  const universeN = wholeNumber(universe);
  const addressN = wholeNumber(address);
  const unpatching = universe.trim() === '' && address.trim() === '';
  const preview =
    universeN !== null && addressN !== null && addressN >= 1 && addressN <= 512 && footprint > 0
      ? rangeText(universeN, addressN, addressN + footprint - 1)
      : null;

  const submit = async (force: boolean) => {
    const numberN = wholeNumber(number);
    const trimmed = name.trim();
    if (numberN === null || numberN < 1) return setProblem(t('patch.numberInvalid'));
    if (!trimmed) return setProblem(t('patch.nameRequired'));
    if (!unpatching) {
      if (universeN === null || universeN < 1 || universeN > 63999) {
        return setProblem(t('patch.addressError.universe'));
      }
      if (addressN === null || addressN < 1 || addressN > 512) {
        return setProblem(t('patch.addressError.address'));
      }
    }
    setProblem(null);
    setBusy(true);
    setError(null);
    try {
      const update = {
        id: row.id,
        ...(numberN !== row.number ? { number: numberN } : {}),
        ...(trimmed !== row.name ? { name: trimmed } : {}),
        ...(modeId && modeId !== row.modeId ? { modeId } : {}),
      };
      const saveFields = async () => {
        if (Object.keys(update).length > 1) {
          await run(fixtureUpdate, { updates: [update], allowOverlap: force });
        }
      };
      const savePatch = async () => {
        if (unpatching) {
          if (row.universe !== null) await run(fixtureUnpatch, { ids: [row.id] });
        } else if (
          universeN !== null &&
          addressN !== null &&
          (universeN !== row.universe || addressN !== row.address)
        ) {
          await run(fixturePatch, {
            assignments: [{ id: row.id, universe: universeN, address: addressN }],
            allowOverlap: force,
          });
        }
      };
      // Each step is checked against the patch as it is then: a bigger mode is checked where the
      // fixture will be, so move it first; a smaller one is applied first to free the space.
      if (footprint > row.footprint) {
        await savePatch();
        await saveFields();
      } else {
        await saveFields();
        await savePatch();
      }
      onOpenChange(false);
    } catch (e) {
      setError(describeError(t, e));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit(false);
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={t('patchEdit.title', { name: `${row.number} ${row.name}` })}
      description={t('patchEdit.description')}
    >
      <form onSubmit={onSubmit} noValidate className={dialog.form} data-testid="fixture-edit-form">
        <div className={styles.fields}>
          <Field label={t('patch.column.number')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              value={number}
              onChange={(e) => setNumber(e.target.value)}
            />
          </Field>
          <Field label={t('patch.column.name')}>
            <input
              className={controls.input}
              value={name}
              maxLength={200}
              autoFocus
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label={t('patchEdit.mode')} hint={row.profileLabel || undefined}>
            <select
              className={controls.input}
              value={modeId}
              disabled={modes.length < 2}
              onChange={(e) => setModeId(e.target.value)}
            >
              {modes.length === 0 ? <option value={row.modeId}>{row.modeName}</option> : null}
              {modes.map((m) => (
                <option key={m.id} value={m.id}>
                  {t('patchEdit.modeOption', { name: m.name, count: m.footprint })}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className={styles.fields}>
          <Field label={t('patch.universe')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              max={63999}
              value={universe}
              onChange={(e) => setUniverse(e.target.value)}
            />
          </Field>
          <Field label={t('patch.startAddress')} hint={t('patchEdit.addressHint')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              max={512}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </Field>
        </div>
        <p className={styles.note}>
          {unpatching
            ? t('patchEdit.willUnpatch')
            : preview
              ? t('patchEdit.preview', { range: preview, count: footprint })
              : ''}
        </p>
        {problem ? (
          <p role="alert" className={styles.warn}>
            {problem}
          </p>
        ) : null}
        {error ? <RigError error={error} busy={busy} onForce={() => void submit(true)} /> : null}
        <div className={dialog.footer}>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy}>
            {t('patchEdit.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
