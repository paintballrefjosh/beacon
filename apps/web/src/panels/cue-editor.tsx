import { ATTRIBUTE_CATEGORIES, cueSetTiming, cueUpdate } from '@beacon/core';
import type { AttributeCategory, Preset } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useCuelist, usePresets, useProgramRun } from '../api/program.js';
import { cueUpdateEffects } from '../api/effects-contract.js';
import { reviewOf } from '../api/review-model.js';
import { useFixtures, useProfiles } from '../api/rig.js';
import { useCan } from '../api/session.js';
import { formatDateTime } from '../i18n/format.js';
import {
  formatPercent,
  formatSeconds,
  parseDmx,
  parsePercent,
  parseSeconds,
  toDmx,
} from '../lib/cue-format.js';
import { buildCueLook, capabilityName } from '../lib/cue-look.js';
import type { FixtureLookRows, LookRow, ValueState } from '../lib/cue-look.js';
import { errorMessage } from '../lib/errors.js';
import { usePreviewCue } from '../lib/preview-cue.js';
import { colorIntentHex } from '../lib/program-colors.js';
import { useWatchChanges } from '../state/change-watch.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { useFixtureSelection } from '../state/selection.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import panel from '../ui/panel.module.css';
import { CueEditorIcon } from '../ui/program-icons.js';
import { CloseIcon } from '../ui/icons.js';
import { ClockIcon } from '../ui/m8-icons.js';
import { CueEffects } from './cue-effects.js';
import { useCellEditor } from './cell-editor.js';
import styles from './cue-editor.module.css';
import grid from './grid.module.css';
import { definePanel } from './panel-definition.js';
import { AiBadge, ReviewButtons } from './review-ui.js';
import { TimecodeTriggerDialog } from './timecode-trigger-dialog.js';
import tcStyles from './timecode.module.css';

type Unit = 'percent' | 'dmx';

const rowId = (fixtureId: string, key: string) => `${fixtureId}::${key}`;

/** The 8/16/24-bit resolution of the channel behind a row (8 when the profile has none). */
const resolutionOf = (row: LookRow): 8 | 16 | 24 => row.channel?.resolution ?? 8;

function ValueChip(props: { row: LookRow; presets: ReadonlyMap<string, Preset> }) {
  const { t } = useTranslation();
  const { value } = props.row;
  if (value.kind === 'color') {
    const color = colorIntentHex(value.color);
    return (
      <span className={styles.colorValue}>
        <span
          className={styles.swatch}
          style={{ background: color }}
          role="img"
          aria-label={t('cueEditor.swatch', { color })}
        />
        <span className={grid.mono}>{color}</span>
        {value.color.whiteBoost ? (
          <span className={styles.tag}>{t('cueEditor.whiteBoost')}</span>
        ) : null}
      </span>
    );
  }
  if (value.kind === 'preset') {
    const preset = props.presets.get(value.presetId);
    return preset ? (
      <span
        className={styles.presetChip}
        title={t('cueEditor.presetTitle', { category: preset.category })}
      >
        {t('cueEditor.presetChip', { number: preset.number, name: preset.name })}
      </span>
    ) : (
      <span className={`${styles.presetChip} ${styles.missing}`}>
        {t('cueEditor.presetMissing')}
      </span>
    );
  }
  return null;
}

/**
 * The cue's one fade time (every parameter fades over it). Type a time and press Enter or leave
 * the field to save it; a wrong entry is put back and reported.
 */
function FadeField(props: {
  seconds: number;
  disabled: boolean;
  onSave: (seconds: number) => void;
  onInvalid: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(formatSeconds(props.seconds));
  useEffect(() => setText(formatSeconds(props.seconds)), [props.seconds]);
  const commit = () => {
    const seconds = parseSeconds(text);
    if (seconds === null) {
      setText(formatSeconds(props.seconds));
      props.onInvalid();
    } else if (seconds !== props.seconds) {
      props.onSave(seconds);
    }
  };
  return (
    <label className={styles.fade} title={t('cueSheet.help.fade')}>
      <span>{t('cueEditor.fade')}</span>
      <input
        className={`${controls.input} ${styles.fadeInput}`}
        value={text}
        inputMode="decimal"
        disabled={props.disabled}
        maxLength={8}
        aria-label={t('cueEditor.fadeLabel')}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          }
        }}
      />
      <span>{t('cueEditor.seconds')}</span>
    </label>
  );
}

/** Cue Editor: what the focused cue does to each fixture, and where each value comes from. */
function CueEditorPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const mayEdit = can('program.edit');
  const run = useProgramRun();
  const history = useProgramHistory();
  const focus = useCueFocus();
  const cuelist = useCuelist(focus.cuelistId);
  const fixtures = useFixtures();
  const profiles = useProfiles();
  const presets = usePresets();
  const selection = useFixtureSelection();
  const [categories, setCategories] = useState<ReadonlySet<AttributeCategory>>(
    () => new Set(ATTRIBUTE_CATEGORIES),
  );
  const [onlySelected, setOnlySelected] = useState(false);
  const [unit, setUnit] = useState<Unit>('percent');
  const [problem, setProblem] = useState<string | null>(null);
  const [showPrevious, setShowPrevious] = useState(false);
  const [editingTimecode, setEditingTimecode] = useState(false);
  const previewCue = usePreviewCue();
  const scroller = useRef<HTMLDivElement>(null);
  useWatchChanges({ entity: 'cue', cuelistId: focus.cuelistId });
  useWatchChanges({ entity: 'cuelist', id: focus.cuelistId });

  useEffect(() => {
    if (cuelist.data) {
      cueFocus.retainCues(cuelist.data.id, new Set(cuelist.data.cues.map((c) => c.id)));
    }
  }, [cuelist.data]);

  const cue = cuelist.data?.cues.find((c) => c.id === focus.cueId) ?? null;
  // A cue an AI changed waits for review; "Show previous" swaps in how it was before (read only).
  const review = reviewOf(cue);
  const pending = review?.status === 'pending' ? review : null;
  const previous = pending?.previous ?? null;
  const showingPrevious = showPrevious && previous !== null;
  const canEdit = mayEdit && !showingPrevious;
  useEffect(() => {
    setShowPrevious(false);
  }, [focus.cueId]);
  const presetById = useMemo(
    () => new Map<string, Preset>((presets.data ?? []).map((p) => [p.id, p])),
    [presets.data],
  );

  // The cuelist as shown: with the AI-changed cue swapped for how it was, while "Show previous".
  const shownCuelist = useMemo(() => {
    const list = cuelist.data;
    if (!list || !showingPrevious || !previous) return list;
    return {
      ...list,
      cues: list.cues.map((c) =>
        c.id === focus.cueId
          ? { ...c, ...previous, id: c.id, number: c.number, cuelistId: c.cuelistId }
          : c,
      ),
    };
  }, [cuelist.data, focus.cueId, showingPrevious, previous]);

  const look = useMemo<FixtureLookRows[] | null>(() => {
    if (!shownCuelist || !focus.cueId || !fixtures.data || !profiles.data) return null;
    return buildCueLook(shownCuelist, focus.cueId, fixtures.data, profiles.data);
  }, [shownCuelist, focus.cueId, fixtures.data, profiles.data]);
  const shownCue = shownCuelist?.cues.find((c) => c.id === focus.cueId) ?? null;

  const selected = useMemo(() => new Set(selection), [selection]);
  const allCategories = categories.size === ATTRIBUTE_CATEGORIES.length;

  const visible = useMemo(() => {
    if (!look) return [];
    const out: FixtureLookRows[] = [];
    for (const group of look) {
      if (onlySelected && !selected.has(group.fixtureId)) continue;
      const rows = group.rows.filter((r) => categories.has(r.category));
      // A fixture that has values, none of them in a shown category, is hidden; a released
      // fixture (no values at all) stays while every category is on.
      if (rows.length === 0 && (group.rows.length > 0 || !allCategories)) continue;
      out.push({ ...group, rows });
    }
    return out;
  }, [look, onlySelected, selected, categories, allCategories]);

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
        await run(cueUpdate, {
          cueId: cue.id,
          valuesPatch: {
            set: { [found.group.fixtureId]: { [found.row.key]: { kind: 'raw', value } } },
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
    patch(() =>
      run(cueUpdate, {
        cueId: cue?.id ?? '',
        valuesPatch: { remove: [{ fixtureId, attribute: key }] },
      }),
    );
  const removeFixture = (fixtureId: string) =>
    patch(() => run(cueUpdate, { cueId: cue?.id ?? '', valuesPatch: { remove: [{ fixtureId }] } }));
  const setCapability = (fixtureId: string, key: string, id: string) =>
    patch(() =>
      run(cueUpdate, {
        cueId: cue?.id ?? '',
        valuesPatch: { set: { [fixtureId]: { [key]: { kind: 'capability', id } } } },
      }),
    );

  const toggleCategory = (category: AttributeCategory) =>
    setCategories((current) => {
      const next = new Set(current);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });

  const stateLabel = (state: ValueState, from: LookRow['from']): string =>
    state === 'tracked' && from
      ? t('cueEditor.state.trackedFrom', { number: from.cueNumber })
      : t(`cueEditor.state.${state}`);

  // ---- render -----------------------------------------------------------------------------

  let body;
  if (!focus.cuelistId || (!cuelist.isPending && !cue && !cuelist.isError)) {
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
    body = <div className={panel.empty}>{t('cueEditor.filteredOut')}</div>;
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
                      data-attribute={row.key}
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
                              title={t('cueEditor.editValueHint')}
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

  const heading = cue
    ? t('cueEditor.heading', {
        number: cue.number,
        name: cue.name || t('cueEditor.unnamed'),
        cuelist: cuelist.data?.name ?? '',
        mode: t(`cueSheet.mode.${cue.mode}`),
      })
    : t('cueEditor.noCue');

  return (
    <div className={`${panel.root} ${styles.root}`} onKeyDown={history.onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('cueEditor.toolbar')}>
        <h2 className={styles.heading}>{heading}</h2>
        {cue && cue.trigger.kind === 'timecode' ? (
          <button
            type="button"
            className={tcStyles.tcChip}
            disabled={!mayEdit}
            title={t('cueEditor.timecodeTitle')}
            aria-label={t('cueEditor.timecodeChip', { frame: cue.trigger.frame })}
            onClick={() => setEditingTimecode(true)}
          >
            <ClockIcon size={12} />
            {cue.trigger.frame}
          </button>
        ) : null}
        {cue ? (
          <FadeField
            seconds={cue.timing.fadeSec}
            disabled={!canEdit}
            onSave={(seconds) =>
              void patch(() => run(cueSetTiming, { cueId: cue.id, timing: { fadeSec: seconds } }))
            }
            onInvalid={() => setProblem(t('cueSheet.timeInvalid'))}
          />
        ) : null}
        <span className={panel.spacer} />
        {mayEdit && cue ? <HistoryButtons history={history} /> : null}
      </div>
      {cue && pending && focus.cuelistId ? (
        <div className={styles.review} role="region" aria-label={t('aiReview.bannerLabel')}>
          <AiBadge review={pending} />
          <p className={styles.reviewText}>
            {t(previous ? 'aiReview.bannerChanged' : 'aiReview.bannerNew', {
              name: pending.by.displayName,
              time: formatDateTime(pending.at),
            })}
            {showingPrevious ? ` ${t('aiReview.showingPrevious')}` : ''}
          </p>
          <div className={styles.reviewActions}>
            <Button onClick={() => previewCue(focus.cuelistId ?? '', cue.id)}>
              {t('aiReview.preview')}
            </Button>
            {previous ? (
              <Button aria-pressed={showingPrevious} onClick={() => setShowPrevious((on) => !on)}>
                {showingPrevious ? t('aiReview.showCurrent') : t('aiReview.showPrevious')}
              </Button>
            ) : null}
            <ReviewButtons
              cueNumber={cue.number}
              target={{
                cuelistId: focus.cuelistId,
                cueId: cue.id,
                cueNumber: cue.number,
                isNew: previous === null,
              }}
            />
          </div>
        </div>
      ) : null}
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
          {shownCue && shownCuelist ? (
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
      {mayEdit && cue && cuelist.data ? (
        <TimecodeTriggerDialog
          target={
            editingTimecode
              ? {
                  cueId: cue.id,
                  cueNumber: cue.number,
                  frame: cue.trigger.kind === 'timecode' ? cue.trigger.frame : '',
                  cuelist: { id: cuelist.data.id, timecode: cuelist.data.timecode },
                }
              : null
          }
          onClose={() => setEditingTimecode(false)}
        />
      ) : null}
    </div>
  );
}

export const cueEditorPanel = definePanel({
  id: 'cueEditor',
  titleKey: 'cueEditor.panelTitle',
  descriptionKey: 'cueEditor.panelDescription',
  icon: CueEditorIcon,
  component: CueEditorPanel,
  permission: 'program.edit',
  singleton: true,
});
