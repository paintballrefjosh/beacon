import { fixtureAdd } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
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
import { sameChoice } from '../lib/add-fixtures-choice.js';
import type { FixtureChoice } from '../lib/add-fixtures-choice.js';
import {
  defaultNameTemplate,
  overlapsOfItem,
  placementProblem,
  previewAddFixtures,
} from '../lib/add-fixtures.js';
import type { ExistingSpan, PlacementProblem } from '../lib/add-fixtures.js';
import { describeError } from '../lib/command-errors.js';
import type { DescribedError } from '../lib/command-errors.js';
import { buildRows, formatAddress } from '../lib/patch-rows.js';
import { rangeText } from '../lib/patch-universe.js';
import { useDebounced } from '../lib/use-debounced.js';
import { patchAddStore, usePatchAddRequest } from '../state/patch-add.js';
import { fixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import dialog from '../ui/dialog.module.css';
import { useToast } from '../ui/toast.js';
import { venueProfileFor } from './add-fixtures-run.js';
import styles from './add-fixtures-form.module.css';
import { RigError } from './rig-error.js';

export type { FixtureChoice };

export interface AddFixturesFormProps {
  /**
   * `dialog`: opened from a toolbar button, closes when done. `panel`: the Add fixtures panel;
   * it follows what the Library and the universe grid ask for and publishes a live preview for
   * the grid to outline.
   */
  variant: 'dialog' | 'panel';
  /** Start with this fixture type already chosen. */
  initialChoice?: FixtureChoice | undefined;
  /** ... in this mode (index into the profile's modes). */
  initialModeIndex?: number | undefined;
  /** ... patched here (the start address then stays as given until the user asks for next free). */
  initialPlacement?: { universe: number; address: number } | undefined;
  /** The fixtures were added. */
  onDone?: () => void;
  /** The dialog's Cancel button; left out without it. */
  onCancel?: () => void;
}

const toInt = (text: string, fallback: number) => {
  const n = Math.trunc(Number(text));
  return Number.isFinite(n) ? n : fallback;
};

/**
 * The "Add fixtures" form, shared by the dialog (toolbar) and the Add fixtures panel: pick a
 * fixture type from the library or the venue, a mode, how many, and where to patch them (the next
 * free address, or a start address with an optional gap). A live preview shows the resulting
 * numbers, names and addresses (including universe wraps and overlaps) before anything is made.
 */
export function AddFixturesForm({
  variant,
  initialChoice,
  initialModeIndex,
  initialPlacement,
  onDone,
  onCancel,
}: AddFixturesFormProps) {
  const { t } = useTranslation();
  const run = useRigRun();
  const toast = useToast();
  const profiles = useProfiles();
  const fixtures = useFixtures();
  const manufacturers = useLibraryManufacturers();
  const request = usePatchAddRequest();
  const isPanel = variant === 'panel';
  /** Requests made before the popup opened are not for it: it opened with what it was given. */
  const mountRev = useRef(request.rev);

  const [query, setQuery] = useState('');
  const [manufacturer, setManufacturer] = useState('');
  const debounced = useDebounced(query, 250);
  const search = useLibrarySearch(debounced, manufacturer);

  const [choice, setChoice] = useState<FixtureChoice | null>(initialChoice ?? null);
  const [modeIndex, setModeIndex] = useState(initialModeIndex ?? 0);
  const [count, setCount] = useState('1');
  const [startNumber, setStartNumber] = useState('');
  const [numberTouched, setNumberTouched] = useState(false);
  const [template, setTemplate] = useState('');
  const [templateTouched, setTemplateTouched] = useState(false);
  const [patchNow, setPatchNow] = useState(true);
  const [universe, setUniverse] = useState(String(initialPlacement?.universe ?? 1));
  const [address, setAddress] = useState(String(initialPlacement?.address ?? 1));
  const [gap, setGap] = useState('0');
  /** Let a batch that does not fit in one universe carry on in the next. */
  const [wrap, setWrap] = useState(false);
  /** Follow the next free address as the other fields change. */
  const [auto, setAuto] = useState(initialPlacement === undefined);
  const autoRef = useRef(auto);
  autoRef.current = auto;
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

  // The panel follows the Library ("Use in patch") and a click on a free cell of the grid.
  useEffect(() => {
    if (request.rev === 0 || (!isPanel && request.rev === mountRev.current)) return;
    if (request.choice) {
      setChoice(request.choice);
      setModeIndex(request.modeIndex ?? 0);
      setTemplateTouched(false);
      setError(null);
    }
    if (request.universe !== null && request.address !== null) {
      setPatchNow(true);
      setUniverse(String(request.universe));
      setAddress(String(request.address));
      setAuto(false);
      autoRef.current = false;
    }
    // Only a new request (rev) changes the form.
  }, [request.rev]);

  useEffect(() => {
    return patchAddStore.registerOpen(isPanel ? 'panel' : 'popup');
  }, [isPanel]);

  useEffect(() => {
    if (!numberTouched) setStartNumber(String(nextNumber));
  }, [numberTouched, nextNumber]);

  useEffect(() => {
    if (profile && !templateTouched) setTemplate(defaultNameTemplate(profile.shortName));
  }, [profile, templateTouched]);

  const countN = toInt(count, 0);
  const universeN = toInt(universe, 0);
  const addressN = toInt(address, 0);
  const gapN = Math.min(511, Math.max(0, toInt(gap, 0)));
  const startNumberN = toInt(startNumber, 0);
  const footprint = mode?.footprint ?? 0;

  const nextFree = useNextFree(
    { universe: universeN, footprint: Math.min(512, footprint + gapN), count: Math.max(1, countN) },
    patchNow && footprint > 0 && universeN >= 1 && universeN <= 63999 && countN >= 1,
  );
  useEffect(() => {
    // `autoRef` is what a request in this same commit just decided (a click on a free cell).
    if (!patchNow || !auto || !autoRef.current || !nextFree.data) return;
    if (nextFree.data.address !== null) setAddress(String(nextFree.data.address));
    else if (nextFree.data.suggestion) {
      setUniverse(String(nextFree.data.suggestion.universe));
      setAddress(String(nextFree.data.suggestion.address));
    }
  }, [patchNow, auto, nextFree.data]);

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
        gap: gapN,
        wrapUniverses: wrap,
      }),
    [
      countN,
      footprint,
      startNumberN,
      template,
      patchNow,
      patchValid,
      universeN,
      addressN,
      gapN,
      wrap,
    ],
  );

  const takenNumbers = useMemo(
    () => new Set((fixtures.data ?? []).map((f) => f.number)),
    [fixtures.data],
  );
  const clashes = preview.items.filter((item) => takenNumbers.has(item.number));

  // Existing fixtures the new ones would share addresses with.
  const existing = useMemo<ExistingSpan[]>(
    () =>
      buildRows(fixtures.data ?? [], venueProfiles, []).patched.flatMap((row) =>
        row.universe !== null && row.address !== null
          ? [
              {
                number: row.number,
                name: row.name,
                universe: row.universe,
                start: row.address,
                end: row.address + Math.max(1, row.footprint) - 1,
              },
            ]
          : [],
      ),
    [fixtures.data, venueProfiles],
  );
  /** Anything wrong with the planned addresses: shared with a fixture, or past address 512. */
  const problem = useMemo<PlacementProblem | null>(
    () =>
      patchNow && patchValid && footprint > 0 && countN >= 1
        ? placementProblem({
            preview,
            existing,
            count: countN,
            footprint,
            gap: gapN,
            universe: universeN,
            address: addressN,
            wrap,
          })
        : null,
    [patchNow, patchValid, footprint, countN, preview, existing, gapN, universeN, addressN, wrap],
  );
  const addressError = (() => {
    if (!patchNow) return undefined;
    if (!patchValid) return t('addFixtures.problem.range');
    if (!problem) return undefined;
    if (problem.kind === 'overflow') {
      return t('addFixtures.problem.overflow', {
        needed: problem.needed,
        address: problem.address,
        left: problem.left,
        universe: problem.universe,
      });
    }
    if (problem.kind === 'overlap') {
      const names = problem.hits.slice(0, 3).map((h) => `${h.number} ${h.name}`);
      const more = problem.hits.length - names.length;
      return t('addFixtures.problem.overlap', {
        range: rangeText(problem.universe, problem.from, problem.to),
        names: names.join(', ') + (more > 0 ? t('addFixtures.problem.more', { count: more }) : ''),
        used: rangeText(problem.universe, problem.usedFrom, problem.usedTo),
      });
    }
    return problem.reason;
  })();
  /** The new fixtures that run into others, for the preview table. */
  const overlapIndexes = useMemo(
    () =>
      new Set(
        preview.items.flatMap((item) =>
          overlapsOfItem(item, existing).length > 0 ? [item.index] : [],
        ),
      ),
    [preview.items, existing],
  );

  // The grid outlines the addresses the fixtures would take, and what is wrong with them.
  useEffect(() => {
    if (problem?.kind === 'overflow') {
      patchAddStore.setPreview([
        { universe: problem.universe, start: problem.address, end: 512, bad: true },
      ]);
      return;
    }
    patchAddStore.setPreview(
      preview.items.flatMap((item) =>
        item.universe !== null && item.address !== null && item.endAddress !== null
          ? [
              {
                universe: item.universe,
                start: item.address,
                end: Math.min(512, item.endAddress),
                label: item.name,
              },
            ]
          : [],
      ),
    );
  }, [preview, problem]);
  useEffect(() => {
    return () => patchAddStore.setPreview([]);
  }, []);

  const formValid =
    profile !== undefined &&
    mode !== undefined &&
    countN >= 1 &&
    countN <= 512 &&
    startNumberN >= 1 &&
    template.trim().length > 0 &&
    (!patchNow || patchValid) &&
    preview.ok &&
    problem === null &&
    clashes.length === 0;

  const submit = async () => {
    if (!profile || !mode) return;
    setBusy(true);
    setError(null);
    try {
      const target = await venueProfileFor(run, profile, modeIndex, choice?.kind === 'library');
      const result = await run(fixtureAdd, {
        profileId: target.profileId,
        modeId: target.modeId,
        count: countN,
        startNumber: startNumberN,
        name: template.trim(),
        ...(patchNow ? { universe: universeN, startAddress: addressN, wrapUniverses: wrap } : {}),
        ...(patchNow && gapN > 0 ? { addressGap: gapN } : {}),
        allowOverlap: false,
      });
      fixtureSelection.set(result.fixtures.map((f) => f.id));
      toast.push({
        kind: 'success',
        message: t('addFixtures.added', { count: result.fixtures.length }),
      });
      // Ready for the next batch: the next number and the next free address.
      setNumberTouched(false);
      setAuto(true);
      onDone?.();
    } catch (e) {
      setError(describeError(t, e));
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (formValid) void submit();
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
    setError(null);
  };

  const selectedLabel = profile ? `${profile.manufacturer} ${profile.model}` : null;
  const shown =
    preview.items.length <= 10
      ? preview.items
      : [...preview.items.slice(0, 4), null, ...preview.items.slice(-4)];

  // The popup opens with the type already chosen (from the Library); it then shows the settings
  // only, with a way to change the type.
  const compact = !isPanel && choice !== null;

  const nextFreeAvailable =
    nextFree.data !== undefined && (nextFree.data.address !== null || nextFree.data.suggestion);

  return (
    <div className={styles.wrap}>
      <form
        onSubmit={onSubmit}
        className={`${styles.layout} ${styles.panelLayout}`}
        data-testid="patch-add-form"
      >
        {compact ? null : (
          <section className={styles.chooser} aria-label={t('addFixtures.chooseHeading')}>
            <h3 className={styles.heading}>{t('addFixtures.chooseHeading')}</h3>
            <div className={styles.searchRow}>
              <Field label={t('addFixtures.search')}>
                <input
                  className={controls.input}
                  type="search"
                  value={query}
                  autoFocus={!isPanel}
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
            {isPanel ? <p className={styles.hint}>{t('patchAdd.libraryHint')}</p> : null}
          </section>
        )}

        <section className={styles.settings} aria-label={t('addFixtures.settingsHeading')}>
          <h3 className={styles.heading}>
            {compact ? t('addFixtures.settingsHeadingShort') : t('addFixtures.settingsHeading')}
          </h3>
          {!choice ? (
            <p className={styles.notice}>
              {isPanel ? t('patchAdd.pickFirst') : t('addFixtures.pickFirst')}
            </p>
          ) : libraryChoice && libraryFixture.isPending ? (
            <p className={styles.notice}>{t('common.loading')}</p>
          ) : libraryChoice && libraryFixture.isError ? (
            <p role="alert">{t('errors.loadFailed')}</p>
          ) : profile && mode ? (
            <>
              <p className={styles.chosen}>
                <strong>{selectedLabel}</strong>
                {compact ? (
                  <Button variant="ghost" onClick={() => setChoice(null)}>
                    {t('addFixtures.changeType')}
                  </Button>
                ) : null}
              </p>
              <Field label={t('addFixtures.mode')}>
                <select
                  className={controls.select}
                  value={modeIndex}
                  onChange={(e) => {
                    setModeIndex(Number(e.target.value));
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
                    onChange={(e) => setCount(e.target.value)}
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
                <>
                  <div className={styles.row3}>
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
                    <Field label={t('patch.startAddress')} error={addressError}>
                      <input
                        className={controls.input}
                        type="number"
                        min={1}
                        max={512}
                        title={addressError}
                        data-testid="patch-add-address"
                        value={address}
                        onChange={(e) => {
                          setAddress(e.target.value);
                          setAuto(false);
                        }}
                      />
                    </Field>
                    <Field label={t('patchAdd.gap')} hint={t('patchAdd.gapHint')}>
                      <input
                        className={controls.input}
                        type="number"
                        min={0}
                        max={511}
                        value={gap}
                        onChange={(e) => setGap(e.target.value)}
                      />
                    </Field>
                  </div>
                  <div className={styles.autoRow}>
                    <label className={controls.checkbox}>
                      <input
                        type="checkbox"
                        checked={auto}
                        onChange={(e) => setAuto(e.target.checked)}
                      />
                      {t('patchAdd.autoAddress')}
                    </label>
                    {!auto ? (
                      <Button
                        disabled={!nextFreeAvailable}
                        onClick={() => {
                          const data = nextFree.data;
                          if (!data) return;
                          if (data.address !== null) setAddress(String(data.address));
                          else if (data.suggestion) {
                            setUniverse(String(data.suggestion.universe));
                            setAddress(String(data.suggestion.address));
                          }
                          setAuto(true);
                        }}
                      >
                        {t('patch.useNextFree')}
                      </Button>
                    ) : null}
                  </div>
                  <label className={controls.checkbox}>
                    <input
                      type="checkbox"
                      checked={wrap}
                      onChange={(e) => setWrap(e.target.checked)}
                    />
                    {t('addFixtures.wrapOption')}
                  </label>
                </>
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
                        <tr
                          key={item.index}
                          data-testid={`preview-${i}`}
                          className={overlapIndexes.has(item.index) ? styles.overlapRow : undefined}
                        >
                          <td>{item.number}</td>
                          <td>{item.name}</td>
                          <td className={styles.mono}>
                            {item.universe !== null &&
                            item.address !== null &&
                            item.endAddress !== null
                              ? `${formatAddress(item.universe, item.address)}–${String(item.endAddress).padStart(3, '0')}`
                              : t('addFixtures.notPatched')}
                            {item.wrapped ? ` ${t('patch.wrapped')}` : ''}
                            {overlapIndexes.has(item.index) ? ` ${t('patchAdd.overlapMark')}` : ''}
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              </div>
              {preview.ok && patchNow && preview.items.length > 0 ? (
                <p className={styles.hint} data-testid="patch-add-range">
                  {(() => {
                    const first = preview.items[0];
                    const last = preview.items[preview.items.length - 1];
                    if (
                      !first ||
                      !last ||
                      first.universe === null ||
                      first.address === null ||
                      last.universe === null ||
                      last.endAddress === null
                    ) {
                      return null;
                    }
                    return t('patchAdd.lands', {
                      from: rangeText(first.universe, first.address, first.address),
                      to: rangeText(last.universe, last.endAddress, last.endAddress),
                    });
                  })()}
                </p>
              ) : null}
            </>
          ) : null}
          {error ? <RigError error={error} busy={busy} /> : null}
        </section>

        <div className={`${dialog.footer} ${styles.footer}`}>
          {!isPanel && onCancel ? (
            <Button size="touch" onClick={onCancel}>
              {t('common.cancel')}
            </Button>
          ) : null}
          <Button size="touch" variant="primary" type="submit" disabled={busy || !formValid}>
            {isPanel
              ? t('patchAdd.submit')
              : t('addFixtures.confirm', { count: Math.max(0, countN) })}
          </Button>
        </div>
      </form>
    </div>
  );
}
