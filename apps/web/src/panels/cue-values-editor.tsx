import { usePresetSource } from '../api/preset-links.js';
import { ATTRIBUTE_CATEGORIES, cueUpdate } from '@beacon/core';
import type {
  AttributeCategory,
  CueRecord,
  FixtureId,
  FixtureValuesPatch,
  Preset,
} from '@beacon/core';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCuelist, usePresets, useProgramRun } from '../api/program.js';
import { cueUpdateEffects } from '../api/effects-contract.js';
import { reviewOf } from '../api/review-model.js';
import { useFixtures, useProfiles } from '../api/rig.js';
import { formatPercent, parseDmx, parsePercent, toDmx } from '../lib/cue-format.js';
import {
  buildCueLook,
  capabilityName,
  carriedCount,
  isCarried,
  withoutCarried,
} from '../lib/cue-look.js';
import type { FixtureLookRows, LookRow, ValueState } from '../lib/cue-look.js';
import { errorMessage } from '../lib/errors.js';
import { useFixtureSelection } from '../state/selection.js';
import { useShowCarried } from '../state/show-carried.js';
import { Button } from '../ui/button.js';
import { CloseIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { ValueChip, resolutionOf } from './cue-contents.js';
import { CueEffects } from './cue-effects.js';
import { useCellEditor } from './cell-editor.js';
import styles from './cue-editor.module.css';
import grid from './grid.module.css';

type Unit = 'percent' | 'dmx';

const rowId = (fixtureId: string, key: string) => `${fixtureId}::${key}`;

/** Edits held back until the owner saves them (the cue Edit dialog). */
export interface StagedCueEdits {
  /** The cue with the staged edits in it: what the table shows and edits. */
  cue: CueRecord;
  onValues: (patch: FixtureValuesPatch) => void;
}

export interface CueValuesEditorProps {
  cuelistId: string | null;
  cueId: string | null;
  /** Values and effects can be changed (false while read only, or showing the previous version). */
  canEdit: boolean;
  /**
   * Stage the edits instead of writing them: nothing is sent to the server and the effects are
   * not listed. Without it every edit is saved at once.
   */
  staged?: StagedCueEdits;
  /** Show the cue as it was before an AI change (read only; `canEdit` should be false). */
  showingPrevious?: boolean;
  /** List the cue's effects above the values (the Cue Editor panel); the dialog has a tab. */
  showEffects?: boolean;
  /** An error to show above the values; failed edits set it through `onProblem`. */
  problem: string | null;
  onProblem: (problem: string | null) => void;
}

/**
 * What the cue does to each fixture and where each value comes from (SPEC 5.2): the category and
 * unit filters, the effects it runs, and the values table, editable in place. In the Cue Editor
 * panel every edit goes out as a `cue.update` at once (one undo step each); the cue Edit dialog
 * passes `staged` and saves them all together.
 */
export function CueValuesEditor(props: CueValuesEditorProps) {
  const { t } = useTranslation();
  const { cuelistId, cueId, canEdit, staged, problem, onProblem: setProblem } = props;
  const showEffects = (props.showEffects ?? true) && !staged;
  const run = useProgramRun();
  const cuelist = useCuelist(cuelistId);
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const presets = usePresets();
  const selection = useFixtureSelection();
  const [categories, setCategories] = useState<ReadonlySet<AttributeCategory>>(
    () => new Set(ATTRIBUTE_CATEGORIES),
  );
  const [onlySelected, setOnlySelected] = useState(false);
  const [unit, setUnit] = useState<Unit>('percent');
  const [showCarried, setShowCarried] = useShowCarried();
  const scroller = useRef<HTMLDivElement>(null);

  const saved = cuelist.data?.cues.find((c) => c.id === cueId) ?? null;
  const stagedCue = staged?.cue ?? null;
  const cue = saved && stagedCue ? stagedCue : saved;
  const review = reviewOf(cue);
  const previous = review?.status === 'pending' ? review.previous : null;
  const showingPrevious = props.showingPrevious === true && previous !== null;
  const presetSource = usePresetSource();
  const presetById = useMemo(
    () => new Map<string, Preset>((presets.data ?? []).map((p) => [p.id, p])),
    [presets.data],
  );

  // The cuelist as shown: with the staged edits in the cue, or with the AI-changed cue swapped
  // for how it was, while "Show previous". Carried values are worked out from this.
  const shownCuelist = useMemo(() => {
    const list = cuelist.data;
    if (list && stagedCue) {
      return { ...list, cues: list.cues.map((c) => (c.id === cueId ? { ...c, ...stagedCue } : c)) };
    }
    if (!list || !showingPrevious || !previous) return list;
    return {
      ...list,
      cues: list.cues.map((c) =>
        c.id === cueId
          ? { ...c, ...previous, id: c.id, number: c.number, cuelistId: c.cuelistId }
          : c,
      ),
    };
  }, [cuelist.data, cueId, stagedCue, showingPrevious, previous]);

  const look = useMemo<FixtureLookRows[] | null>(() => {
    if (!shownCuelist || !cueId || !fixtures.data || !profiles.data) return null;
    return buildCueLook(shownCuelist, cueId, fixtures.data, profiles.data, presetSource);
  }, [shownCuelist, cueId, fixtures.data, profiles.data, presetSource]);
  const shownCue = shownCuelist?.cues.find((c) => c.id === cueId) ?? null;

  const selected = useMemo(() => new Set(selection), [selection]);
  const allCategories = categories.size === ATTRIBUTE_CATEGORIES.length;

  // What is carried over from earlier cues (tracked values, values held from the previous cue);
  // the toggle only appears when the cue has some.
  const carried = useMemo(() => (look ? carriedCount(look) : 0), [look]);
  const shownLook = useMemo(
    () => (look && !showCarried ? withoutCarried(look) : look),
    [look, showCarried],
  );

  const visible = useMemo(() => {
    if (!shownLook) return [];
    const out: FixtureLookRows[] = [];
    for (const group of shownLook) {
      if (onlySelected && !selected.has(group.fixtureId)) continue;
      const rows = group.rows.filter((r) => categories.has(r.category));
      // A fixture that has values, none of them in a shown category, is hidden; a released
      // fixture (no values at all) stays while every category is on.
      if (rows.length === 0 && (group.rows.length > 0 || !allCategories)) continue;
      out.push({ ...group, rows });
    }
    return out;
  }, [shownLook, onlySelected, selected, categories, allCategories]);

  const rowsById = useMemo(() => {
    const map = new Map<string, { group: FixtureLookRows; row: LookRow }>();
    for (const group of visible)
      for (const row of group.rows) map.set(rowId(group.fixtureId, row.key), { group, row });
    return map;
  }, [visible]);
  const editableIds = useMemo(
    () => [...rowsById].filter(([, { row }]) => row.value.kind === 'raw').map(([id]) => id),
    [rowsById],
  );

  /** Change the cue's values: staged, or saved at once. */
  const writeValues = async (valuesPatch: FixtureValuesPatch): Promise<void> => {
    if (staged) staged.onValues(valuesPatch);
    else await run(cueUpdate, { cueId: cue?.id ?? '', valuesPatch });
  };

  const editor = useCellEditor<'value'>({
    scroller,
    textOf: (id) => {
      const found = rowsById.get(id);
      if (!canEdit || !found || found.row.value.kind !== 'raw') return null;
      return unit === 'percent'
        ? formatPercent(found.row.value.value)
        : String(toDmx(found.row.value.value, resolutionOf(found.row)));
    },
    neighbour: (id, _col, direction) => {
      const next = editableIds[editableIds.indexOf(id) + direction];
      return next === undefined ? null : { rowId: next, col: 'value' };
    },
    apply: async (id, _col, text) => {
      const found = rowsById.get(id);
      if (!found || !cue) return null;
      const value =
        unit === 'percent' ? parsePercent(text) : parseDmx(text, resolutionOf(found.row));
      if (value === null) {
        return unit === 'percent'
          ? t('cueEditor.percentInvalid')
          : t('cueEditor.dmxInvalid', { max: 2 ** resolutionOf(found.row) - 1 });
      }
      try {
        await writeValues({
          set: {
            [found.group.fixtureId as FixtureId]: {
              [found.row.key]: { kind: 'raw' as const, value },
            },
          },
        });
        return null;
      } catch (error) {
        return errorMessage(t, error);
      }
    },
  });

  const patch = async (action: () => Promise<unknown>): Promise<void> => {
    setProblem(null);
    try {
      await action();
    } catch (error) {
      setProblem(errorMessage(t, error));
    }
  };

  const removeValue = (fixtureId: string, key: string) =>
    patch(() => writeValues({ remove: [{ fixtureId: fixtureId as FixtureId, attribute: key }] }));
  const removeFixture = (fixtureId: string) =>
    patch(() => writeValues({ remove: [{ fixtureId: fixtureId as FixtureId }] }));
  const setCapability = (fixtureId: string, key: string, id: string) =>
    patch(() =>
      writeValues({
        set: { [fixtureId as FixtureId]: { [key]: { kind: 'capability' as const, id } } },
      }),
    );

  const toggleCategory = (category: AttributeCategory) =>
    setCategories((current) => {
      const next = new Set(current);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });

  const carriedLabel = (row: LookRow): string =>
    row.state === 'tracked' && row.from
      ? t('cueEditor.carriedFrom', { number: row.from.cueNumber })
      : t('cueEditor.carriedHeld');

  const stateLabel = (state: ValueState, from: LookRow['from']): string =>
    state === 'tracked' && from
      ? t('cueEditor.state.trackedFrom', { number: from.cueNumber })
      : t(`cueEditor.state.${state}`);

  // ---- render -----------------------------------------------------------------------------

  let body;
  if (!cuelistId || (!cuelist.isPending && !cue && !cuelist.isError)) {
    body = <div className={panel.empty}>{t('cueEditor.pickCue')}</div>;
  } else if (cuelist.isError || fixtures.isError || profiles.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (!look) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (look.length === 0) {
    body = (
      <div className={panel.empty}>
        {cue?.mode === 'tracking' ? t('cueEditor.emptyTracking') : t('cueEditor.empty')}
      </div>
    );
  } else if (visible.length === 0) {
    body = (
      <div className={panel.empty}>
        {!showCarried && carried > 0 && categories.size === ATTRIBUTE_CATEGORIES.length
          ? t('cueEditor.onlyCarried')
          : t('cueEditor.filteredOut')}
      </div>
    );
  } else {
    body = (
      <div
        ref={scroller}
        className={grid.scroller}
        role="grid"
        aria-label={t('cueEditor.tableLabel', { number: cue?.number ?? '' })}
        tabIndex={0}
      >
        <div className={`${grid.grid} ${styles.grid}`}>
          <div className={`${grid.row} ${grid.head}`} role="row">
            <div role="columnheader">{t('cueEditor.column.attribute')}</div>
            <div role="columnheader">{t('cueEditor.column.category')}</div>
            <div role="columnheader">{t('cueEditor.column.value')}</div>
            <div role="columnheader">{t('cueEditor.column.source')}</div>
            <div role="columnheader">
              <span className="sr-only">{t('common.actions')}</span>
            </div>
          </div>
          {visible.map((group) => {
            const fixtureLabel = group.fixture
              ? `${group.fixture.number} ${group.fixture.name}`
              : t('cueEditor.unknownFixture');
            const recorded = group.rows.some((r) => r.state === 'recorded');
            return (
              <div key={group.fixtureId} role="rowgroup" data-fixture={group.fixture?.number}>
                <div
                  className={`${grid.row} ${styles.fixtureRow}`}
                  role="row"
                  data-state={group.state}
                >
                  <div role="gridcell" className={styles.fixtureName}>
                    <strong>{fixtureLabel}</strong>
                    {group.profile ? (
                      <span className={grid.muted}>
                        {' '}
                        · {group.profile.shortName ?? group.profile.model}
                      </span>
                    ) : null}
                  </div>
                  <div role="gridcell">
                    {group.state === 'released' ? (
                      <span className={styles.badge} data-state="released">
                        {t('cueEditor.state.released')}
                      </span>
                    ) : null}
                  </div>
                  <div role="gridcell" className={styles.removeCell}>
                    {canEdit && recorded ? (
                      <Button
                        variant="ghost"
                        aria-label={t('cueEditor.removeFixture', { fixture: fixtureLabel })}
                        title={t('cueEditor.removeFixtureTitle')}
                        onClick={() => void removeFixture(group.fixtureId)}
                      >
                        <CloseIcon size={14} />
                      </Button>
                    ) : null}
                  </div>
                </div>
                {group.rows.map((row) => {
                  const id = rowId(group.fixtureId, row.key);
                  const editingThis = editor.isEditing(id, 'value');
                  const capabilities = row.channel?.capabilities ?? [];
                  const rowLabel = `${fixtureLabel} ${row.key}`;
                  const capabilityId = row.value.kind === 'capability' ? row.value.id : '';
                  return (
                    <div
                      key={id}
                      className={grid.row}
                      role="row"
                      data-state={row.state}
                      data-carried={isCarried(row) ? 'true' : undefined}
                      data-attribute={row.key}
                      title={isCarried(row) ? carriedLabel(row) : undefined}
                    >
                      <div role="gridcell" className={styles.attribute}>
                        <span>{row.key}</span>
                        {row.channel?.name && row.channel.name !== row.attribute ? (
                          <span className={grid.muted}> · {row.channel.name}</span>
                        ) : null}
                      </div>
                      <div role="gridcell" className={grid.muted}>
                        {t(`cueEditor.category.${row.category}`)}
                      </div>
                      <div
                        role="gridcell"
                        data-editing={editingThis ? 'true' : undefined}
                        className={styles.valueCell}
                      >
                        {row.value.kind === 'raw' ? (
                          editingThis ? (
                            editor.input(id, 'value', {
                              label: t('cueEditor.editing', { name: rowLabel }),
                              inputMode: 'decimal',
                              maxLength: 8,
                            })
                          ) : (
                            <button
                              type="button"
                              className={styles.valueButton}
                              disabled={!canEdit}
                              aria-label={t('cueEditor.editValue', { name: rowLabel })}
                              title={
                                isCarried(row)
                                  ? `${carriedLabel(row)}. ${t('cueEditor.editCarriedHint')}`
                                  : t('cueEditor.editValueHint')
                              }
                              onDoubleClick={() => editor.start(id, 'value')}
                              onKeyDown={(event) => {
                                // Double-click (or Enter / F2) edits; a single click only focuses.
                                if (event.key === 'Enter' || event.key === 'F2') {
                                  event.preventDefault();
                                  editor.start(id, 'value');
                                }
                              }}
                            >
                              {unit === 'percent'
                                ? `${formatPercent(row.value.value)}%`
                                : toDmx(row.value.value, resolutionOf(row))}
                            </button>
                          )
                        ) : row.value.kind === 'capability' ? (
                          capabilities.length > 0 && canEdit ? (
                            <select
                              className={grid.cellSelect}
                              value={capabilityId}
                              aria-label={t('cueEditor.capabilityOf', { name: rowLabel })}
                              onChange={(event) =>
                                void setCapability(group.fixtureId, row.key, event.target.value)
                              }
                            >
                              {capabilities.some((c) => c.id === capabilityId) ? null : (
                                <option value={capabilityId}>{capabilityId}</option>
                              )}
                              {capabilities.map((c) => (
                                <option key={c.id} value={c.id}>
                                  {c.name}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span>
                              {capabilityName(row.channel, capabilityId) ?? capabilityId}
                              {row.value.value !== undefined
                                ? ` (${formatPercent(row.value.value)}%)`
                                : ''}
                            </span>
                          )
                        ) : (
                          <ValueChip row={row} presets={presetById} />
                        )}
                      </div>
                      <div role="gridcell">
                        <span className={styles.badge} data-state={row.state}>
                          {stateLabel(row.state, row.from)}
                        </span>
                      </div>
                      <div role="gridcell" className={styles.removeCell}>
                        {canEdit && row.state === 'recorded' ? (
                          <Button
                            variant="ghost"
                            aria-label={t('cueEditor.removeValue', { name: rowLabel })}
                            title={t('cueEditor.removeValueTitle')}
                            onClick={() => void removeValue(group.fixtureId, row.key)}
                          >
                            <CloseIcon size={14} />
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <>
      {cue ? (
        <>
          <div className={styles.filters}>
            <div className={styles.chips} role="group" aria-label={t('cueEditor.categories')}>
              {ATTRIBUTE_CATEGORIES.map((category) => (
                <button
                  key={category}
                  type="button"
                  className={styles.chip}
                  aria-pressed={categories.has(category)}
                  onClick={() => toggleCategory(category)}
                >
                  {t(`cueEditor.category.${category}`)}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={styles.chip}
              aria-pressed={onlySelected}
              title={t('cueEditor.onlySelectedTitle')}
              onClick={() => setOnlySelected((on) => !on)}
            >
              {t('cueEditor.onlySelected', { count: selection.length })}
            </button>
            {carried > 0 ? (
              <button
                type="button"
                className={styles.chip}
                aria-pressed={showCarried}
                title={t('cueEditor.showCarriedTitle')}
                onClick={() => setShowCarried(!showCarried)}
              >
                {t('cueEditor.showCarried', { count: carried })}
              </button>
            ) : null}
            <div className={styles.chips} role="group" aria-label={t('cueEditor.units')}>
              {(['percent', 'dmx'] as const).map((u) => (
                <button
                  key={u}
                  type="button"
                  className={styles.chip}
                  aria-pressed={unit === u}
                  onClick={() => setUnit(u)}
                >
                  {t(`cueEditor.unit.${u}`)}
                </button>
              ))}
            </div>
            <ul className={styles.legend} aria-label={t('cueEditor.legend')}>
              {(['recorded', 'tracked', 'held', 'released'] as const).map((state) => (
                <li key={state}>
                  <span className={styles.badge} data-state={state}>
                    {t(`cueEditor.legendItem.${state}`)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          {problem ? (
            <div className={styles.problem} role="alert">
              {problem}
            </div>
          ) : null}
          {showEffects && shownCue && shownCuelist ? (
            <CueEffects
              cue={shownCue}
              cues={shownCuelist.cues}
              canEdit={canEdit}
              onChange={(input) => {
                void patch(() => run(cueUpdateEffects, { cueId: shownCue.id, ...input }));
              }}
            />
          ) : null}
        </>
      ) : null}
      {body}
    </>
  );
}
