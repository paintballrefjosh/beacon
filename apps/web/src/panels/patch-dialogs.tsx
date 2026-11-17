import { fixturePatch, fixtureRenumber, packSequential } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNextFree } from '../api/rig.js';
import type { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import type { DescribedError } from '../lib/command-errors.js';
import { formatAddress } from '../lib/patch-rows.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import dialog from '../ui/dialog.module.css';
import styles from './patch-dialogs.module.css';
import { RigError } from './rig-error.js';

type Run = ReturnType<typeof useRigRun>;

const toInt = (text: string, fallback: number) => {
  const n = Math.trunc(Number(text));
  return Number.isFinite(n) ? n : fallback;
};

export interface PatchSequentialDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The selected fixtures in selection order. */
  rows: readonly PatchRow[];
  run: Run;
}

/** "Patch selected sequentially": universe + start address with next-free and a live preview. */
export function PatchSequentialDialog({
  open,
  onOpenChange,
  rows,
  run,
}: PatchSequentialDialogProps) {
  const { t } = useTranslation();
  const [universe, setUniverse] = useState('1');
  const [address, setAddress] = useState('1');
  const [gap, setGap] = useState('0');
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | null>(null);

  const firstPatched = rows.find((r) => r.universe !== null);
  useEffect(() => {
    if (!open) return;
    setUniverse(String(firstPatched?.universe ?? 1));
    setAddress('1');
    setGap('0');
    setTouched(false);
    setError(null);
    // Reset only when the dialog opens.
  }, [open]);

  const footprints = rows.map((r) => r.footprint);
  const missing = rows.filter((r) => r.footprint < 1);
  const gapN = Math.max(0, toInt(gap, 0));
  const total = footprints.reduce((sum, f) => sum + f, 0) + gapN * Math.max(0, rows.length - 1);
  const universeN = toInt(universe, 0);
  const addressN = toInt(address, 0);

  const nextFree = useNextFree(
    { universe: universeN, footprint: Math.min(512, Math.max(1, total)), count: 1 },
    open && universeN >= 1 && universeN <= 63999,
  );
  const suggested = nextFree.data?.address ?? null;
  const suggestion = nextFree.data?.suggestion ?? null;
  useEffect(() => {
    if (!open || touched || !nextFree.data) return;
    if (nextFree.data.address !== null) setAddress(String(nextFree.data.address));
    else if (nextFree.data.suggestion) {
      setUniverse(String(nextFree.data.suggestion.universe));
      setAddress(String(nextFree.data.suggestion.address));
    }
  }, [open, touched, nextFree.data]);

  const preview = useMemo(() => {
    if (missing.length > 0 || addressN < 1 || addressN > 512) return null;
    return packSequential(footprints, { universe: universeN, address: addressN }, { gap: gapN });
  }, [rows, universeN, addressN, gapN]);

  const valid = universeN >= 1 && universeN <= 63999 && addressN >= 1 && addressN <= 512;

  const submit = async (force: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await run(fixturePatch, {
        sequential: {
          ids: rows.map((r) => r.id),
          universe: universeN,
          address: addressN,
          gap: gapN,
          wrapUniverses: true,
        },
        allowOverlap: force,
      });
      onOpenChange(false);
    } catch (e) {
      setError(describeError(t, e));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (valid && preview?.ok) void submit(false);
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={t('patch.patchSelectedTitle', { count: rows.length })}
      description={t('patch.patchSelectedHint')}
    >
      <form onSubmit={onSubmit} className={dialog.form}>
        <div className={styles.fields}>
          <Field label={t('patch.universe')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              max={63999}
              value={universe}
              onChange={(e) => {
                setUniverse(e.target.value);
                setTouched(false);
              }}
            />
          </Field>
          <Field label={t('patch.startAddress')} hint={t('patch.startAddressHint')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              max={512}
              value={address}
              onChange={(e) => {
                setAddress(e.target.value);
                setTouched(true);
              }}
            />
          </Field>
          <Field label={t('patch.gap')} hint={t('patch.gapHint')}>
            <input
              className={controls.input}
              type="number"
              min={0}
              max={511}
              value={gap}
              onChange={(e) => setGap(e.target.value)}
            />
          </Field>
          <div className={styles.nextFree}>
            <Button
              disabled={suggested === null && !suggestion}
              onClick={() => {
                if (suggested !== null) setAddress(String(suggested));
                else if (suggestion) {
                  setUniverse(String(suggestion.universe));
                  setAddress(String(suggestion.address));
                }
                setTouched(false);
              }}
            >
              {t('patch.useNextFree')}
            </Button>
          </div>
        </div>
        {nextFree.data ? (
          <p className={styles.note}>
            {suggested !== null
              ? t('patch.nextFreeHere', { universe: universeN, address: suggested })
              : suggestion
                ? t('patch.nextFreeElsewhere', {
                    universe: universeN,
                    other: suggestion.universe,
                    address: suggestion.address,
                  })
                : (nextFree.data.reason ?? t('patch.nextFreeNone'))}
          </p>
        ) : null}

        {missing.length > 0 ? (
          <p role="alert" className={styles.warn}>
            {t('patch.unknownFootprint', { names: missing.map((r) => r.name).join(', ') })}
          </p>
        ) : null}
        {preview && !preview.ok ? (
          <p role="alert" className={styles.warn}>
            {preview.reason}
          </p>
        ) : null}
        {preview?.ok ? (
          <>
            {preview.placements.some((p) => p.wrapped) ? (
              <p className={styles.warn}>
                {t('patch.wrapNotice', {
                  count: preview.placements.filter((p) => p.wrapped).length,
                })}
              </p>
            ) : null}
            <div className={styles.preview} role="region" aria-label={t('patch.preview')}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>{t('patch.column.number')}</th>
                    <th>{t('patch.column.name')}</th>
                    <th>{t('patch.column.address')}</th>
                    <th>{t('patch.column.end')}</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.placements.map((p, i) => {
                    const row = rows[i];
                    if (!row) return null;
                    return (
                      <tr key={row.id}>
                        <td>{row.number}</td>
                        <td>{row.name}</td>
                        <td className={styles.mono}>
                          {formatAddress(p.universe, p.address)}
                          {p.wrapped ? ` ${t('patch.wrapped')}` : ''}
                        </td>
                        <td className={styles.mono}>
                          {formatAddress(p.universe, p.address + row.footprint - 1)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        ) : null}

        {error ? <RigError error={error} busy={busy} onForce={() => void submit(true)} /> : null}
        <div className={dialog.footer}>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            type="submit"
            disabled={busy || !valid || !preview?.ok}
          >
            {t('patch.patchAction')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export interface RenumberDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: readonly PatchRow[];
  run: Run;
}

/** Give the selected fixtures consecutive numbers, in the order they were selected. */
export function RenumberDialog({ open, onOpenChange, rows, run }: RenumberDialogProps) {
  const { t } = useTranslation();
  const [start, setStart] = useState('1');
  const [step, setStep] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | null>(null);

  useEffect(() => {
    if (!open) return;
    setStart(String(rows[0]?.number ?? 1));
    setStep('1');
    setError(null);
    // Reset only when the dialog opens.
  }, [open]);

  const startN = toInt(start, 0);
  const stepN = toInt(step, 0);
  const valid = startN >= 1 && stepN >= 1 && stepN <= 1000;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      await run(fixtureRenumber, {
        ids: rows.map((r) => r.id),
        start: startN,
        step: stepN,
      });
      onOpenChange(false);
    } catch (e) {
      setError(describeError(t, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={t('patch.renumberTitle', { count: rows.length })}
      description={t('patch.renumberHint')}
    >
      <form onSubmit={(event) => void submit(event)} className={dialog.form}>
        <div className={styles.fields}>
          <Field label={t('patch.firstNumber')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              value={start}
              autoFocus
              onChange={(e) => setStart(e.target.value)}
            />
          </Field>
          <Field label={t('patch.numberStep')}>
            <input
              className={controls.input}
              type="number"
              min={1}
              max={1000}
              value={step}
              onChange={(e) => setStep(e.target.value)}
            />
          </Field>
        </div>
        {valid ? (
          <p className={styles.note}>
            {t('patch.renumberPreview', {
              first: startN,
              last: startN + stepN * (rows.length - 1),
            })}
          </p>
        ) : null}
        {error ? <RigError error={error} /> : null}
        <div className={dialog.footer}>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy || !valid}>
            {t('patch.renumberAction')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
