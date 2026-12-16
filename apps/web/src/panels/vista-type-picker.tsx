import type { FixtureProfile } from '@beacon/core';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { libraryFixtureSchema, previewImport, useLibrarySearch } from '../api/rig.js';
import { useCan, useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { useDebounced } from '../lib/use-debounced.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ErrorBanner } from '../ui/field.js';
import { IMPORT_ACCEPT } from './library-import-dialog.js';
import styles from './import-vista-dialog.module.css';

export interface TypeChoice {
  profile: FixtureProfile;
  modeId: string;
}

/** The fixture profile and mode for one fixture type of the patch export. */
export function VistaTypePicker(props: {
  type: string;
  fixtures: number;
  choice: TypeChoice | undefined;
  disabled: boolean;
  onChange: (choice: TypeChoice | undefined) => void;
}) {
  const { t } = useTranslation();
  const client = useClient();
  const canImportFile = useCan()('library.edit');
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const debounced = useDebounced(query.trim(), 250);
  const search = useLibrarySearch(debounced, '', 8);
  const { choice } = props;

  const load = async (read: () => Promise<FixtureProfile>) => {
    setBusy(true);
    setError(null);
    try {
      const profile = await read();
      // With one mode there is nothing to ask.
      const only = profile.modes.length === 1 ? profile.modes[0] : undefined;
      props.onChange({ profile, modeId: only?.id ?? '' });
      setQuery('');
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setBusy(false);
    }
  };
  const fromLibrary = (key: string) =>
    load(async () => {
      const found = await client.request('GET', `/library/fixtures/${encodeURIComponent(key)}`, {
        schema: libraryFixtureSchema,
      });
      return found.profile;
    });
  const fromFile = (file: File) =>
    load(async () => (await previewImport(client, file, { filename: file.name })).profile);

  return (
    <fieldset className={styles.type} disabled={props.disabled || busy}>
      <legend>{t('importVista.type', { type: props.type, count: props.fixtures })}</legend>
      {choice ? (
        <div className={styles.row}>
          <span className={styles.grow}>
            {choice.profile.manufacturer} {choice.profile.model}
          </span>
          <select
            className={controls.select}
            aria-label={t('importVista.mode', { type: props.type })}
            value={choice.modeId}
            onChange={(event) => props.onChange({ ...choice, modeId: event.target.value })}
          >
            <option value="">{t('importVista.pickMode')}</option>
            {choice.profile.modes.map((mode) => (
              <option key={mode.id} value={mode.id}>
                {t('importVista.modeOption', { name: mode.name, count: mode.footprint })}
              </option>
            ))}
          </select>
          <Button onClick={() => props.onChange(undefined)}>{t('importVista.change')}</Button>
        </div>
      ) : (
        <>
          <div className={styles.row}>
            <input
              type="search"
              className={`${controls.input} ${styles.grow}`}
              placeholder={t('importVista.search')}
              aria-label={t('importVista.searchFor', { type: props.type })}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {canImportFile ? (
              <Button onClick={() => input.current?.click()}>{t('importVista.fromFile')}</Button>
            ) : null}
            <input
              ref={input}
              type="file"
              hidden
              accept={IMPORT_ACCEPT}
              aria-label={t('importVista.fileFor', { type: props.type })}
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void fromFile(file);
              }}
            />
          </div>
          {debounced && search.data ? (
            search.data.results.length === 0 ? (
              <p className={styles.hint}>{search.data.hint ?? t('importVista.noMatch')}</p>
            ) : (
              <ul className={styles.results}>
                {search.data.results.map((entry) => (
                  <li key={entry.key}>
                    <button type="button" onClick={() => void fromLibrary(entry.key)}>
                      {entry.manufacturer} {entry.model}
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </>
      )}
      {error ? <ErrorBanner title={error} /> : null}
    </fieldset>
  );
}
