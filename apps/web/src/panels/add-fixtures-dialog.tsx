import { fixtureAdd, profileAdd } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useFixtures,
  useLibraryFixture,
  useLibraryManufacturers,
  useLibrarySearch,
  useNextFree,
  useProfiles,
} from '../api/rig.js';
import type { LibraryEntry } from '../api/rig.js';
import { useRigRun } from '../api/use-rig-run.js';
import { defaultNameTemplate, previewAddFixtures } from '../lib/add-fixtures.js';
import { describeError } from '../lib/command-errors.js';
import type { DescribedError } from '../lib/command-errors.js';
import { formatAddress } from '../lib/patch-rows.js';
import { useDebounced } from '../lib/use-debounced.js';
import { fixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import dialog from '../ui/dialog.module.css';
import { useToast } from '../ui/toast.js';
import styles from './add-fixtures-dialog.module.css';
import { RigError } from './rig-error.js';

export type FixtureChoice = { kind: 'library'; key: string } | { kind: 'venue'; profileId: string };

export interface AddFixturesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open with this fixture type already chosen. */
  initialChoice?: FixtureChoice | undefined;
}

const toInt = (text: string, fallback: number) => {
  const n = Math.trunc(Number(text));
  return Number.isFinite(n) ? n : fallback;
};

const sameChoice = (a: FixtureChoice | null, b: FixtureChoice) =>
  a !== null &&
  a.kind === b.kind &&
  (a.kind === 'library'
    ? a.key === (b as typeof a).key
    : a.profileId === (b as typeof a).profileId);

/**
 * "Add fixtures": pick a fixture type from the library or the venue, a mode, how many, and where
 * to patch them. A live preview shows the resulting numbers, names and addresses (including
 * universe wraps) before anything is created.
 */
export function AddFixturesDialog({ open, onOpenChange, initialChoice }: AddFixturesDialogProps) {
  const { t } = useTranslation();
  const run = useRigRun();
  const toast = useToast();
  const profiles = useProfiles();
  const fixtures = useFixtures();
  const manufacturers = useLibraryManufacturers();

  const [query, setQuery] = useState('');
  const [manufacturer, setManufacturer] = useState('');
  const debounced = useDebounced(query, 250);
  const search = useLibrarySearch(debounced, manufacturer);

  const [choice, setChoice] = useState<FixtureChoice | null>(null);
  const [modeIndex, setModeIndex] = useState(0);
  const [count, setCount] = useState('1');
  const [startNumber, setStartNumber] = useState('');
  const [numberTouched, setNumberTouched] = useState(false);
  const [template, setTemplate] = useState('');
  const [templateTouched, setTemplateTouched] = useState(false);
  const [patchNow, setPatchNow] = useState(true);
  const [universe, setUniverse] = useState('1');
  const [address, setAddress] = useState('1');
  const [addressTouched, setAddressTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DescribedError | null>(null);

  const venueProfiles = profiles.data ?? [];
  const libraryChoice = choice?.kind === 'library' ? choice.key : null;
  const libraryFixture = useLibraryFixture(libraryChoice);

  const profile: FixtureProfile | undefined =
    choice?.kind === 'venue'
      ? venueProfiles.find((p) => p.id === choice.profileId)
      : libraryFixture.data?.profile;
  const mode = profile?.modes[modeIndex] ?? profile?.modes[0];

  const nextNumber = Math.max(0, ...(fixtures.data ?? []).map((f) => f.number)) + 1;

  // Reset when the dialog opens.
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setManufacturer('');
    setChoice(initialChoice ?? null);
    setModeIndex(0);
    setCount('1');
    setNumberTouched(false);
    setTemplateTouched(false);
    setPatchNow(true);
    setUniverse('1');
    setAddress('1');
    setAddressTouched(false);
    setError(null);
    // Only on open: later changes to `initialChoice` must not wipe the user's input.
  }, [open]);

  useEffect(() => {
    if (!numberTouched) setStartNumber(String(nextNumber));
  }, [numberTouched, nextNumber, open]);

  useEffect(() => {
    if (profile && !templateTouched) setTemplate(defaultNameTemplate(profile.shortName));
  }, [profile, templateTouched]);

  const countN = toInt(count, 0);
  const universeN = toInt(universe, 0);
  const addressN = toInt(address, 0);
  const startNumberN = toInt(startNumber, 0);
  const footprint = mode?.footprint ?? 0;

  const nextFree = useNextFree(
    { universe: universeN, footprint, count: Math.max(1, countN) },
    open && patchNow && footprint > 0 && universeN >= 1 && universeN <= 63999 && countN >= 1,
  );
  useEffect(() => {
    if (!open || !patchNow || addressTouched || !nextFree.data) return;
    if (nextFree.data.address !== null) setAddress(String(nextFree.data.address));
    else if (nextFree.data.suggestion) {
      setUniverse(String(nextFree.data.suggestion.universe));
      setAddress(String(nextFree.data.suggestion.address));
    }
  }, [open, patchNow, addressTouched, nextFree.data]);

  const patchValid = universeN >= 1 && universeN <= 63999 && addressN >= 1 && addressN <= 512;
  const preview = useMemo(
    () =>
      previewAddFixtures({
        count: Math.min(512, Math.max(0, countN)),
        footprint,
        startNumber: Math.max(1, startNumberN),
        numberStep: 1,
        nameTemplate: template,
        universe: patchNow && patchValid ? universeN : null,
        address: patchNow && patchValid ? addressN : null,
        gap: 0,
        wrapUniverses: true,
      }),
    [countN, footprint, startNumberN, template, patchNow, patchValid, universeN, addressN],
  );

  const takenNumbers = useMemo(
    () => new Set((fixtures.data ?? []).map((f) => f.number)),
    [fixtures.data],
  );
  const clashes = preview.items.filter((item) => takenNumbers.has(item.number));
  const formValid =
    profile !== undefined &&
    mode !== undefined &&
    countN >= 1 &&
    countN <= 512 &&
    startNumberN >= 1 &&
    template.trim().length > 0 &&
    (!patchNow || patchValid) &&
    preview.ok &&
    clashes.length === 0;

  const submit = async (force: boolean) => {
    if (!profile || !mode) return;
    setBusy(true);
    setError(null);
    try {
      let profileId = profile.id;
      let modeId = mode.id;
      if (choice?.kind === 'library') {
        const added = await run(profileAdd, profile);
        profileId = added.profile.id;
        const there =
          added.profile.modes.find((m) => m.id === mode.id) ??
          added.profile.modes.find((m) => m.name === mode.name) ??
          added.profile.modes[modeIndex];
        if (there) modeId = there.id;
      }
      const result = await run(fixtureAdd, {
        profileId,
        modeId,
        count: countN,
        startNumber: startNumberN,
        name: template.trim(),
        ...(patchNow ? { universe: universeN, startAddress: addressN } : {}),
        allowOverlap: force,
      });
      fixtureSelection.set(result.fixtures.map((f) => f.id));
      toast.push({
        kind: 'success',
        message: t('addFixtures.added', { count: result.fixtures.length }),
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
    if (formValid) void submit(false);
  };

  const q = query.trim().toLowerCase();
  const venueMatches = venueProfiles.filter(
    (p) => q === '' || `${p.manufacturer} ${p.model}`.toLowerCase().includes(q),
  );
  const venueFiltered = manufacturer
    ? venueMatches.filter((p) => p.manufacturer.toLowerCase() === manufacturer.toLowerCase())
    : venueMatches;
  const libraryResults: LibraryEntry[] = search.data?.results ?? [];

  const choose = (next: FixtureChoice) => {
    setChoice(next);
    setModeIndex(0);
    setTemplateTouched(false);
    setAddressTouched(false);
    setError(null);
  };

  const selectedLabel = profile ? `${profile.manufacturer} ${profile.model}` : null;
  const shown =
    preview.items.length <= 10
      ? preview.items
      : [...preview.items.slice(0, 4), null, ...preview.items.slice(-4)];

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={t('addFixtures.title')}
      description={t('addFixtures.description')}
    >
      <form onSubmit={onSubmit} className={styles.layout}>
        <section className={styles.chooser} aria-label={t('addFixtures.chooseHeading')}>
          <h3 className={styles.heading}>{t('addFixtures.chooseHeading')}</h3>
          <div className={styles.searchRow}>
            <Field label={t('addFixtures.search')}>
              <input
                className={controls.input}
                type="search"
                value={query}
                autoFocus
                placeholder={t('addFixtures.searchPlaceholder')}
                onChange={(e) => setQuery(e.target.value)}
              />
            </Field>
            <Field label={t('addFixtures.manufacturer')}>
              <select
                className={controls.select}
                value={manufacturer}
                onChange={(e) => setManufacturer(e.target.value)}
              >
                <option value="">{t('addFixtures.allManufacturers')}</option>
                {(manufacturers.data?.manufacturers ?? []).map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.name} ({m.count})
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className={styles.results} role="listbox" aria-label={t('addFixtures.results')}>
            {venueFiltered.length > 0 ? (
              <>
                <div className={styles.group}>{t('addFixtures.inVenue')}</div>
                {venueFiltered.map((p) => {
                  const next: FixtureChoice = { kind: 'venue', profileId: p.id };
                  return (
                    <button
                      type="button"
                      role="option"
                      key={p.id}
                      aria-selected={sameChoice(choice, next)}
                      className={styles.result}
                      onClick={() => choose(next)}
                    >
                      <span>
                        <strong>{p.model}</strong>
                        <span className={styles.muted}> · {p.manufacturer}</span>
                      </span>
                      <span className={styles.muted}>
                        {t('addFixtures.modeCount', { count: p.modes.length })}
                      </span>
                    </button>
                  );
                })}
              </>
            ) : null}
            {search.data?.available === false && libraryResults.length === 0 ? (
              <p className={styles.notice} role="status">
                {t('addFixtures.libraryMissing')}
              </p>
            ) : null}
            {libraryResults.length > 0 ? (
              <>
                <div className={styles.group}>{t('addFixtures.fromLibrary')}</div>
                {libraryResults.map((entry) => {
                  const next: FixtureChoice = { kind: 'library', key: entry.key };
                  return (
                    <button
                      type="button"
                      role="option"
                      key={entry.key}
                      aria-selected={sameChoice(choice, next)}
                      className={styles.result}
                      onClick={() => choose(next)}
                    >
                      <span>
                        <strong>{entry.model}</strong>
                        <span className={styles.muted}> · {entry.manufacturer}</span>
                      </span>
                      <span className={styles.muted}>
                        {entry.source === 'user' ? t('addFixtures.mine') : entry.modes.length}
                      </span>
                    </button>
                  );
                })}
              </>
            ) : null}
            {venueFiltered.length === 0 && libraryResults.length === 0 && !search.isFetching ? (
              <p className={styles.notice}>{t('addFixtures.noResults')}</p>
            ) : null}
          </div>
        </section>

        <section className={styles.settings} aria-label={t('addFixtures.settingsHeading')}>
          <h3 className={styles.heading}>{t('addFixtures.settingsHeading')}</h3>
          {!choice ? (
            <p className={styles.notice}>{t('addFixtures.pickFirst')}</p>
          ) : libraryChoice && libraryFixture.isPending ? (
            <p className={styles.notice}>{t('common.loading')}</p>
          ) : libraryChoice && libraryFixture.isError ? (
            <p role="alert">{t('errors.loadFailed')}</p>
          ) : profile && mode ? (
            <>
              <p className={styles.chosen}>
                <strong>{selectedLabel}</strong>
              </p>
              <Field label={t('addFixtures.mode')}>
                <select
                  className={controls.select}
                  value={modeIndex}
                  onChange={(e) => {
                    setModeIndex(Number(e.target.value));
                    setAddressTouched(false);
                  }}
                >
                  {profile.modes.map((m, i) => (
                    <option key={m.id} value={i}>
                      {t('addFixtures.modeOption', { name: m.name, footprint: m.footprint })}
                    </option>
                  ))}
                </select>
              </Field>
              <div className={styles.row3}>
                <Field label={t('addFixtures.count')}>
                  <input
                    className={controls.input}
                    type="number"
                    min={1}
                    max={512}
                    value={count}
                    onChange={(e) => {
                      setCount(e.target.value);
                      setAddressTouched(false);
                    }}
                  />
                </Field>
                <Field label={t('addFixtures.startNumber')}>
                  <input
                    className={controls.input}
                    type="number"
                    min={1}
                    value={startNumber}
                    onChange={(e) => {
                      setStartNumber(e.target.value);
                      setNumberTouched(true);
                    }}
                  />
                </Field>
                <Field label={t('addFixtures.nameTemplate')} hint={t('addFixtures.nameHint')}>
                  <input
                    className={controls.input}
                    value={template}
                    maxLength={200}
                    onChange={(e) => {
                      setTemplate(e.target.value);
                      setTemplateTouched(true);
                    }}
                  />
                </Field>
              </div>
              <label className={controls.checkbox}>
                <input
                  type="checkbox"
                  checked={patchNow}
                  onChange={(e) => setPatchNow(e.target.checked)}
                />
                {t('addFixtures.patchNow')}
              </label>
              {patchNow ? (
                <div className={styles.row3}>
                  <Field label={t('patch.universe')}>
                    <input
                      className={controls.input}
                      type="number"
                      min={1}
                      max={63999}
                      value={universe}
                      onChange={(e) => {
                        setUniverse(e.target.value);
                        setAddressTouched(false);
                      }}
                    />
                  </Field>
                  <Field label={t('patch.startAddress')}>
                    <input
                      className={controls.input}
                      type="number"
                      min={1}
                      max={512}
                      value={address}
                      onChange={(e) => {
                        setAddress(e.target.value);
                        setAddressTouched(true);
                      }}
                    />
                  </Field>
                  <div className={styles.nextFree}>
                    <Button
                      disabled={
                        !nextFree.data ||
                        (nextFree.data.address === null && !nextFree.data.suggestion)
                      }
                      onClick={() => {
                        const data = nextFree.data;
                        if (!data) return;
                        if (data.address !== null) setAddress(String(data.address));
                        else if (data.suggestion) {
                          setUniverse(String(data.suggestion.universe));
                          setAddress(String(data.suggestion.address));
                        }
                        setAddressTouched(false);
                      }}
                    >
                      {t('patch.useNextFree')}
                    </Button>
                  </div>
                </div>
              ) : (
                <p className={styles.muted}>{t('addFixtures.unpatchedHint')}</p>
              )}
              {patchNow && nextFree.data && nextFree.data.address === null ? (
                <p className={styles.warn} role="status">
                  {nextFree.data.suggestion
                    ? t('addFixtures.universeFull', {
                        universe: universeN,
                        other: nextFree.data.suggestion.universe,
                      })
                    : (nextFree.data.reason ?? t('patch.nextFreeNone'))}
                </p>
              ) : null}
              {!preview.ok ? (
                <p className={styles.warn} role="alert">
                  {preview.reason}
                </p>
              ) : null}
              {preview.ok && preview.wraps.length > 0 ? (
                <p className={styles.warn} role="status">
                  {t('addFixtures.wrapNotice', {
                    count: preview.wraps.length,
                    first: preview.items[preview.wraps[0] ?? 0]?.universe ?? 0,
                  })}
                </p>
              ) : null}
              {clashes.length > 0 ? (
                <p className={styles.warn} role="alert">
                  {t('addFixtures.numberTaken', {
                    numbers: clashes
                      .slice(0, 5)
                      .map((c) => c.number)
                      .join(', '),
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
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((item, i) =>
                      item === null ? (
                        <tr key="gap">
                          <td colSpan={3} className={styles.muted}>
                            {t('addFixtures.previewMore', { count: preview.items.length - 8 })}
                          </td>
                        </tr>
                      ) : (
                        <tr key={item.index} data-testid={`preview-${i}`}>
                          <td>{item.number}</td>
                          <td>{item.name}</td>
                          <td className={styles.mono}>
                            {item.universe !== null &&
                            item.address !== null &&
                            item.endAddress !== null
                              ? `${formatAddress(item.universe, item.address)}–${String(item.endAddress).padStart(3, '0')}`
                              : t('addFixtures.notPatched')}
                            {item.wrapped ? ` ${t('patch.wrapped')}` : ''}
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
          {error ? <RigError error={error} busy={busy} onForce={() => void submit(true)} /> : null}
        </section>

        <div className={`${dialog.footer} ${styles.footer}`}>
          <Button size="touch" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button size="touch" variant="primary" type="submit" disabled={busy || !formValid}>
            {t('addFixtures.confirm', { count: Math.max(0, countN) })}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
