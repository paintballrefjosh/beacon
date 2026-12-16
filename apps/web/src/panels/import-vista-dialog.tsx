import type { Show, VistaFile, VistaImportInput, VistaReport } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan, useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { useDebounced } from '../lib/use-debounced.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { ErrorBanner, Field } from '../ui/field.js';
import { useToast } from '../ui/toast.js';
import styles from './import-vista-dialog.module.css';
import { VistaTypePicker } from './vista-type-picker.js';
import type { TypeChoice } from './vista-type-picker.js';

type Swing = 'above' | 'around' | 'below';
interface Block {
  from: string;
  to: string;
  originX: string;
  originY: string;
}
const BLOCK_FIELDS = ['from', 'to', 'originX', 'originY'] as const;

const cueNumberList = (text: string): string[] => text.split(/[\s,;]+/).filter(Boolean);

/**
 * File > Import from Vista…: a new venue and show from a Vista `.v3s` file and its patch export.
 * The choices are kept while the dialog is closed, so closing it by accident loses nothing.
 */
export function ImportVistaDialog(props: {
  open: boolean;
  refresh: readonly (readonly string[])[];
  onClose: () => void;
  onOpenShow: (show: Show) => void;
}) {
  const { t } = useTranslation();
  const client = useClient();
  const canOpen = useCan()('show.open');
  const queryClient = useQueryClient();
  const toast = useToast();
  const showInput = useRef<HTMLInputElement>(null);
  const patchInput = useRef<HTMLInputElement>(null);

  const [showFile, setShowFile] = useState<File | null>(null);
  const [file, setFile] = useState<VistaFile | null>(null);
  const [patch, setPatch] = useState<{ name: string; text: string } | null>(null);
  const [venueName, setVenueName] = useState('');
  const [showName, setShowName] = useState('');
  const [types, setTypes] = useState<Record<string, TypeChoice>>({});
  const [skipped, setSkipped] = useState<string[]>([]);
  const [cueNumbers, setCueNumbers] = useState<Record<string, string>>({});
  const [swing, setSwing] = useState<Swing>('above');
  const [unitsPerMeter, setUnitsPerMeter] = useState('60');
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [checked, setChecked] = useState<{ input: VistaImportInput; report: VistaReport } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'reading' | 'importing' | null>(null);

  const reset = () => {
    setShowFile(null);
    setFile(null);
    setPatch(null);
    setVenueName('');
    setShowName('');
    setTypes({});
    setSkipped([]);
    setCueNumbers({});
    setBlocks([]);
    setChecked(null);
    setError(null);
  };

  const readShow = async (next: File) => {
    setBusy('reading');
    setError(null);
    setFile(null);
    setChecked(null);
    setSkipped([]);
    setCueNumbers({});
    try {
      setFile(await client.uploadVista(next));
      setShowFile(next);
      const base = next.name.replace(/\.v3s$/i, '');
      setVenueName((now) => now || base);
      setShowName((now) => now || base);
    } catch (caught) {
      setShowFile(null);
      setError(errorMessage(t, caught));
    } finally {
      setBusy(null);
    }
  };

  const input = useMemo<VistaImportInput | null>(() => {
    if (!file || !patch || !venueName.trim() || !showName.trim()) return null;
    return {
      venueName: venueName.trim(),
      showName: showName.trim(),
      patch: patch.text,
      types: Object.entries(types)
        .filter(([, choice]) => choice.modeId)
        .map(([type, choice]) => ({ type, ...choice })),
      cuelists: file.cuelists.map((list) => list.name).filter((name) => !skipped.includes(name)),
      cueNumbers: Object.fromEntries(
        Object.entries(cueNumbers)
          .map(([name, text]) => [name, cueNumberList(text)] as const)
          .filter(([name, numbers]) => numbers.length > 0 && !skipped.includes(name)),
      ),
      effectSwing: swing,
      layout: {
        unitsPerMeter: Number(unitsPerMeter) >= 1 ? Number(unitsPerMeter) : 60,
        blocks: blocks
          .filter((block) => BLOCK_FIELDS.every((key) => block[key].trim() !== ''))
          .map((block) => ({
            from: Number(block.from),
            to: Number(block.to),
            originX: Number(block.originX),
            originY: Number(block.originY),
          })),
      },
    };
  }, [file, patch, venueName, showName, types, skipped, cueNumbers, swing, unitsPerMeter, blocks]);

  // Ask the server what the choices would do, a moment after they stop changing.
  const settled = useDebounced(input, 400);
  const source = file?.source;
  useEffect(() => {
    if (!props.open || !settled || !source) return;
    let current = true;
    client
      .checkVista(source, settled)
      .then((report) => {
        if (!current) return;
        setError(null);
        setChecked({ input: settled, report });
      })
      .catch((caught: unknown) => {
        if (!current) return;
        setChecked(null);
        setError(errorMessage(t, caught));
      });
    return () => {
      current = false;
    };
  }, [props.open, settled, source, client, t]);

  const report = checked?.report;
  const ready = !!input && checked?.input === input && report?.problems.length === 0;

  const run = async (openAfter: boolean) => {
    if (!input || !source) return;
    setBusy('importing');
    setError(null);
    try {
      const { show } = await client.importVista(source, input);
      await Promise.all(
        props.refresh.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
      toast.push({ kind: 'success', message: t('importVista.done', { name: show.name }) });
      reset();
      props.onClose();
      if (openAfter) props.onOpenShow(show);
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setBusy(null);
    }
  };

  const importing = busy === 'importing';
  const pickers = report?.types ?? [];

  return (
    <Modal
      open={props.open}
      onOpenChange={(next) => !next && !importing && props.onClose()}
      title={t('importVista.title')}
      description={t('importVista.description')}
      wide
      footer={
        <>
          <Button size="touch" disabled={importing} onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant={canOpen ? 'default' : 'primary'}
            disabled={!ready || busy !== null}
            onClick={() => void run(false)}
          >
            {importing ? t('importVista.importing') : t('importVista.import')}
          </Button>
          {canOpen ? (
            <Button
              size="touch"
              variant="primary"
              disabled={!ready || busy !== null}
              onClick={() => void run(true)}
            >
              {t('importVista.importAndOpen')}
            </Button>
          ) : null}
        </>
      }
    >
      <div className={styles.form}>
        <div className={styles.row}>
          <Button size="touch" disabled={busy !== null} onClick={() => showInput.current?.click()}>
            {t('importVista.chooseShow')}
          </Button>
          <span className={styles.hint}>
            {busy === 'reading' ? t('importVista.reading') : (showFile?.name ?? '')}
          </span>
          <input
            ref={showInput}
            type="file"
            hidden
            accept=".v3s"
            aria-label={t('importVista.chooseShow')}
            data-testid="vista-show-file"
            onChange={(event) => {
              const next = event.target.files?.[0];
              event.target.value = '';
              if (next) void readShow(next);
            }}
          />
        </div>
        <div className={styles.row}>
          <Button size="touch" disabled={importing} onClick={() => patchInput.current?.click()}>
            {t('importVista.choosePatch')}
          </Button>
          <span className={styles.hint}>{patch?.name ?? t('importVista.patchHint')}</span>
          <input
            ref={patchInput}
            type="file"
            hidden
            accept=".csv,text/csv"
            aria-label={t('importVista.choosePatch')}
            data-testid="vista-patch-file"
            onChange={(event) => {
              const next = event.target.files?.[0];
              event.target.value = '';
              if (!next) return;
              void next.text().then((text) => {
                setChecked(null);
                setPatch({ name: next.name, text });
              });
            }}
          />
        </div>
        {error ? <ErrorBanner title={error} /> : null}

        {file && patch ? (
          <>
            <Field label={t('importVista.venueName')}>
              <input
                className={controls.input}
                value={venueName}
                disabled={importing}
                onChange={(event) => setVenueName(event.target.value)}
              />
            </Field>
            <Field label={t('importVista.showName')}>
              <input
                className={controls.input}
                value={showName}
                disabled={importing}
                onChange={(event) => setShowName(event.target.value)}
              />
            </Field>

            {pickers.length > 0 ? (
              <section className={styles.section}>
                <h3>{t('importVista.types')}</h3>
                {pickers.map(({ type, fixtures }) => (
                  <VistaTypePicker
                    key={type}
                    type={type}
                    fixtures={fixtures}
                    choice={types[type]}
                    disabled={importing}
                    onChange={(choice) =>
                      setTypes((now) => {
                        const next = { ...now };
                        if (choice) next[type] = choice;
                        else delete next[type];
                        return next;
                      })
                    }
                  />
                ))}
              </section>
            ) : null}

            <section className={styles.section}>
              <h3>{t('importVista.cuelists')}</h3>
              {file.cuelists.map((list) => (
                <div key={list.name} className={styles.row}>
                  <label className={`${controls.checkbox} ${styles.grow}`}>
                    <input
                      type="checkbox"
                      checked={!skipped.includes(list.name)}
                      disabled={importing}
                      onChange={(event) =>
                        setSkipped((now) =>
                          event.target.checked
                            ? now.filter((name) => name !== list.name)
                            : [...now, list.name],
                        )
                      }
                    />
                    <span>
                      {list.name}{' '}
                      <small className={styles.hint}>
                        {t('importVista.cues', { count: list.cues })}
                      </small>
                    </span>
                  </label>
                  <input
                    className={`${controls.input} ${styles.cueNumbers}`}
                    placeholder={t('importVista.cueNumbers')}
                    aria-label={t('importVista.cueNumbersFor', { name: list.name })}
                    value={cueNumbers[list.name] ?? ''}
                    disabled={importing || skipped.includes(list.name)}
                    onChange={(event) =>
                      setCueNumbers((now) => ({ ...now, [list.name]: event.target.value }))
                    }
                  />
                </div>
              ))}
              <p className={styles.hint}>{t('importVista.cueNumbersHint')}</p>
            </section>

            <details className={styles.section}>
              <summary>{t('importVista.advanced')}</summary>
              <Field label={t('importVista.swing')} hint={t('importVista.swingHint')}>
                <select
                  className={controls.select}
                  value={swing}
                  disabled={importing}
                  onChange={(event) => setSwing(event.target.value as Swing)}
                >
                  {(['above', 'around', 'below'] as const).map((value) => (
                    <option key={value} value={value}>
                      {t(`importVista.swingOption.${value}`)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label={t('importVista.scale')} hint={t('importVista.scaleHint')}>
                <input
                  type="number"
                  min={1}
                  className={controls.input}
                  value={unitsPerMeter}
                  disabled={importing}
                  onChange={(event) => setUnitsPerMeter(event.target.value)}
                />
              </Field>
              <p className={styles.hint}>{t('importVista.blocksHint')}</p>
              {blocks.map((block, index) => (
                <div key={index} className={styles.row}>
                  {BLOCK_FIELDS.map((key) => (
                    <Field key={key} label={t(`importVista.block.${key}`)}>
                      <input
                        type="number"
                        className={`${controls.input} ${styles.number}`}
                        value={block[key]}
                        disabled={importing}
                        onChange={(event) =>
                          setBlocks((now) =>
                            now.map((other, i) =>
                              i === index ? { ...other, [key]: event.target.value } : other,
                            ),
                          )
                        }
                      />
                    </Field>
                  ))}
                  <Button onClick={() => setBlocks((now) => now.filter((_, i) => i !== index))}>
                    {t('importVista.removeBlock')}
                  </Button>
                </div>
              ))}
              <Button
                disabled={importing}
                onClick={() =>
                  setBlocks((now) => [...now, { from: '', to: '', originX: '', originY: '' }])
                }
              >
                {t('importVista.addBlock')}
              </Button>
            </details>

            {report ? <Report report={report} /> : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}

/** What the import would add, what stops it and what it leaves behind. */
function Report({ report }: { report: VistaReport }) {
  const { t } = useTranslation();
  const list = (numbers: number[]) => numbers.join(', ');
  return (
    <section className={styles.section} aria-live="polite">
      <h3>{t('importVista.result')}</h3>
      {report.problems.length > 0 ? (
        <ErrorBanner title={t('importVista.problems')} items={report.problems} />
      ) : null}
      <p>
        {t('importVista.counts', {
          fixtures: report.fixtures,
          groups: report.groups,
          cues: report.cues,
          presets: report.presets,
        })}
      </p>
      <ul className={styles.notes}>
        {report.leftOutFixtures.length > 0 ? (
          <li>{t('importVista.leftOut', { numbers: list(report.leftOutFixtures) })}</li>
        ) : null}
        {report.unplaced.length > 0 ? (
          <li>{t('importVista.unplaced', { numbers: list(report.unplaced) })}</li>
        ) : null}
        {report.skippedEffects.map(({ effect, times }) => (
          <li key={effect}>{t('importVista.skippedEffect', { effect, count: times })}</li>
        ))}
        {report.skippedValues > 0 ? (
          <li>{t('importVista.skippedValues', { count: report.skippedValues })}</li>
        ) : null}
      </ul>
      <p className={styles.hint}>{t('importVista.checkRig')}</p>
    </section>
  );
}
