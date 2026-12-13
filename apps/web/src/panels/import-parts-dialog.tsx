import { showImportParts } from '@beacon/core';
import type { Show, ShowParts } from '@beacon/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useProgramRun } from '../api/program.js';
import { useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { ErrorBanner, Field } from '../ui/field.js';
import { useToast } from '../ui/toast.js';
import styles from './import-parts-dialog.module.css';

interface PartRow {
  id: string;
  label: string;
  note: string;
}
type SectionId = 'cuelists' | 'presets' | 'groups';
type Picked = Record<SectionId, ReadonlySet<string>>;
const NOTHING: Picked = { cuelists: new Set(), presets: new Set(), groups: new Set() };

/**
 * File > Import parts of a show…: bring cuelists, presets and groups of another show on this
 * computer, or of a show file, into the open show. Everything is added as new; what a picked
 * item uses comes along (the server sees to that).
 */
export function ImportPartsDialog(props: {
  open: boolean;
  shows: readonly Show[];
  currentId: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const client = useClient();
  const run = useProgramRun();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [showId, setShowId] = useState('');
  const [parts, setParts] = useState<ShowParts | null>(null);
  const [picked, setPicked] = useState<Picked>(NOTHING);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Only the answer to the latest choice counts. */
  const request = useRef(0);

  useEffect(() => {
    request.current++;
    setShowId('');
    setParts(null);
    setError(null);
    setBusy(false);
  }, [props.open]);

  const load = async (read: () => Promise<ShowParts>) => {
    const mine = ++request.current;
    setParts(null);
    setPicked(NOTHING);
    setError(null);
    setBusy(true);
    try {
      const found = await read();
      if (mine === request.current) setParts(found);
    } catch (caught) {
      if (mine === request.current) setError(errorMessage(t, caught));
    } finally {
      if (mine === request.current) setBusy(false);
    }
  };

  const count = picked.cuelists.size + picked.presets.size + picked.groups.size;

  const submit = async () => {
    if (!parts) return;
    setBusy(true);
    setError(null);
    try {
      const result = await run(showImportParts, {
        source: parts.source,
        cuelistIds: [...picked.cuelists],
        presetIds: [...picked.presets],
        groupIds: [...picked.groups],
      });
      const skipped = result.skippedFixtures.length;
      toast.push({
        kind: skipped > 0 ? 'warning' : 'success',
        message: [
          t('importParts.done', { count, name: parts.show }),
          result.alongside > 0 ? t('importParts.alongside', { count: result.alongside }) : '',
          skipped > 0 ? t('importParts.skipped', { count: skipped }) : '',
        ]
          .filter(Boolean)
          .join(' '),
      });
      props.onClose();
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setBusy(false);
    }
  };

  const note = (here: boolean, text = '') =>
    [text, here ? t('importParts.here') : ''].filter(Boolean).join(' · ');
  const sections: { id: SectionId; rows: PartRow[] }[] = parts
    ? [
        {
          id: 'cuelists',
          rows: parts.cuelists.map((l) => ({
            id: l.id,
            label: `${l.number} ${l.name}`,
            note: note(l.here, t('importParts.cues', { count: l.cueCount })),
          })),
        },
        {
          id: 'presets',
          rows: parts.presets.map((p) => ({
            id: p.id,
            label: `${p.number} ${p.name}`,
            note: note(p.here, p.category),
          })),
        },
        {
          id: 'groups',
          rows: parts.groups.map((g) => ({
            id: g.id,
            label: `${g.number} ${g.name}`,
            note: note(g.here),
          })),
        },
      ]
    : [];
  const others = props.shows
    .filter((show) => show.id !== props.currentId)
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <Modal
      open={props.open}
      onOpenChange={(next) => !next && props.onClose()}
      title={t('importParts.title')}
      description={t('importParts.description')}
      footer={
        <>
          <Button size="touch" onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            disabled={!parts || count === 0 || busy}
            onClick={() => void submit()}
          >
            {t('importParts.submit', { count })}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        <div className={styles.source}>
          {others.length > 0 ? (
            <Field label={t('importParts.from')}>
              <select
                className={controls.select}
                value={showId}
                onChange={(event) => {
                  const id = event.target.value;
                  setShowId(id);
                  if (id) void load(() => client.showParts(id));
                }}
              >
                <option value="">{t('importParts.pickShow')}</option>
                {others.map((show) => (
                  <option key={show.id} value={show.id}>
                    {show.name}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Button size="touch" onClick={() => input.current?.click()}>
            {t('importParts.chooseFile')}
          </Button>
          <input
            ref={input}
            type="file"
            hidden
            accept=".beaconshow"
            aria-label={t('importParts.chooseFile')}
            data-testid="import-parts-file"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              setShowId('');
              void load(() => client.uploadShowParts(file));
            }}
          />
        </div>
        {error ? <ErrorBanner title={error} /> : null}
        {busy && !parts ? <p className={styles.note}>{t('common.loading')}</p> : null}
        {parts ? (
          <>
            <p className={styles.note}>
              {t('importParts.source', { show: parts.show, venue: parts.venue })}
              {parts.sameVenue ? ` ${t('importParts.sameVenue')}` : ''}
            </p>
            {parts.fixtures.missing.length > 0 ? (
              <details className={styles.missing}>
                <summary>
                  {t('importParts.missing', {
                    count: parts.fixtures.missing.length,
                    total: parts.fixtures.total,
                  })}
                </summary>
                <p>{parts.fixtures.missing.join(', ')}</p>
              </details>
            ) : null}
            {sections.map((section) => (
              <Section
                key={section.id}
                title={t(`importParts.${section.id}`)}
                empty={t('importParts.none')}
                rows={section.rows}
                picked={picked[section.id]}
                disabled={busy}
                onChange={(next) => setPicked((all) => ({ ...all, [section.id]: next }))}
              />
            ))}
          </>
        ) : null}
      </div>
    </Modal>
  );
}

function Section(props: {
  title: string;
  empty: string;
  rows: readonly PartRow[];
  picked: ReadonlySet<string>;
  disabled: boolean;
  onChange: (picked: ReadonlySet<string>) => void;
}) {
  const { rows, picked } = props;
  const all = rows.length > 0 && picked.size === rows.length;
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (box.current) box.current.indeterminate = picked.size > 0 && !all;
  }, [picked, all]);
  return (
    <fieldset className={styles.section} disabled={props.disabled}>
      <legend className={styles.legend}>
        {rows.length > 0 ? (
          <label className={controls.checkbox}>
            <input
              ref={box}
              type="checkbox"
              checked={all}
              onChange={() => props.onChange(all ? new Set() : new Set(rows.map((r) => r.id)))}
            />
            {props.title}
          </label>
        ) : (
          props.title
        )}
      </legend>
      {rows.length === 0 ? (
        <p className={styles.note}>{props.empty}</p>
      ) : (
        <ul className={styles.rows}>
          {rows.map((row) => (
            <li key={row.id}>
              <label className={controls.checkbox}>
                <input
                  type="checkbox"
                  checked={picked.has(row.id)}
                  onChange={(event) => {
                    const next = new Set(picked);
                    if (event.target.checked) next.add(row.id);
                    else next.delete(row.id);
                    props.onChange(next);
                  }}
                />
                <span className={styles.name}>{row.label}</span>
                {row.note ? <span className={styles.note}>{row.note}</span> : null}
              </label>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}
