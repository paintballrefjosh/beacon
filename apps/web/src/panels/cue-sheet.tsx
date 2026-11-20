import {
  cueCreate,
  cueDelete,
  cueMove,
  cueRenumber,
  cueSetMode,
  cueSetTiming,
  cueUpdate,
} from '@beacon/core';
import type { CueRecord, CueTrigger } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useActiveCue } from '../api/playback.js';
import { useCuelist, useCuelists, useProgramRun } from '../api/program.js';
import { stopEffectsOf } from '../api/effects-contract.js';
import { reviewOf } from '../api/review-model.js';
import { useCan } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { formatSeconds, parseCueNumber, parseSeconds, triggerWait } from '../lib/cue-format.js';
import { selectionAfterArrow, selectionAfterClick } from '../lib/patch-rows.js';
import { useWatchChanges } from '../state/change-watch.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import { PlusIcon, RefreshIcon } from '../ui/icons.js';
import { ClockIcon, ImportIcon, LinkIcon } from '../ui/m8-icons.js';
import panel from '../ui/panel.module.css';
import { ListIcon } from '../ui/program-icons.js';
import { TrashIcon } from '../ui/rig-icons.js';
import { useCellEditor } from './cell-editor.js';
import type { CellRef } from './cell-editor.js';
import grid from './grid.module.css';
import { definePanel } from './panel-definition.js';
import { PcoImportWizard } from './pco-import-wizard.js';
import { PcoBadge, PcoSyncDialog, isRemovedCue } from './pco-sync.js';
import { AiBadge, ReviewButtons } from './review-ui.js';
import { TimecodeTriggerDialog } from './timecode-trigger-dialog.js';
import type { TimecodeTriggerTarget } from './timecode-trigger-dialog.js';
import styles from './cue-sheet.module.css';
import tcStyles from './timecode.module.css';

type Col = 'number' | 'name' | 'fadeIn' | 'fadeOut' | 'delayIn' | 'delayOut' | 'wait' | 'notes';
const COLS: readonly Col[] = [
  'number',
  'name',
  'fadeIn',
  'fadeOut',
  'delayIn',
  'delayOut',
  'wait',
  'notes',
];

const TIMING_FIELD = {
  fadeIn: 'fadeInSec',
  fadeOut: 'fadeOutSec',
  delayIn: 'delayInSec',
  delayOut: 'delayOutSec',
} as const;

type TriggerKind = 'go' | 'follow' | 'wait' | 'timecode';

function textOf(cue: CueRecord, col: Col): string | null {
  switch (col) {
    case 'number':
      return cue.number;
    case 'name':
      return cue.name;
    case 'notes':
      return cue.notes ?? '';
    case 'wait': {
      const wait = triggerWait(cue.trigger);
      return wait === null ? null : formatSeconds(wait);
    }
    default:
      return formatSeconds(cue.timing[TIMING_FIELD[col]]);
  }
}

/** Cue Sheet: the cues of one cuelist as a spreadsheet (SPEC §10.2). */
function CueSheetPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const run = useProgramRun();
  const history = useProgramHistory();
  const focus = useCueFocus();
  const cuelists = useCuelists();
  const cuelist = useCuelist(focus.cuelistId);
  const active = useActiveCue(focus.cuelistId);
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [dialog, setDialog] = useState<'delete' | 'renumber' | 'import' | 'sync' | null>(null);
  const [timecodeTarget, setTimecodeTarget] = useState<TimecodeTriggerTarget | null>(null);
  const [busy, setBusy] = useState(false);
  // Errors of toolbar and toggle actions have no cell to sit next to: show them as a banner.
  const [problem, setProblem] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  useWatchChanges({ entity: 'cue', cuelistId: focus.cuelistId });
  useWatchChanges({ entity: 'cuelist', id: focus.cuelistId });

  const lists = cuelists.data;
  // Follow the focus: pick the first cuelist when nothing (valid) is focused.
  useEffect(() => {
    if (!lists) return;
    cueFocus.retainCuelists(new Set(lists.map((l) => l.id)));
    const current = cueFocus.get().cuelistId;
    const first = lists[0];
    if (current === null && first) cueFocus.focusCuelist(first.id);
  }, [lists, focus.cuelistId]);

  const cues = useMemo(() => cuelist.data?.cues ?? [], [cuelist.data]);
  const cueById = useMemo(() => new Map<string, CueRecord>(cues.map((c) => [c.id, c])), [cues]);
  const orderedIds = useMemo<string[]>(() => cues.map((c) => c.id), [cues]);
  // The review column (Approve / Reject) only takes room while an AI change waits.
  const hasPending = useMemo(() => cues.some((c) => reviewOf(c)?.status === 'pending'), [cues]);
  // The timecode column only takes room when the cuelist follows timecode or a cue has a time.
  const hasTimecode = useMemo(
    () =>
      cuelist.data?.timecode?.enabled === true || cues.some((c) => c.trigger.kind === 'timecode'),
    [cuelist.data, cues],
  );
  const pcoRef = cuelist.data?.externalRef;

  useEffect(() => {
    if (cuelist.data) {
      cueFocus.retainCues(cuelist.data.id, new Set(cuelist.data.cues.map((c) => c.id)));
    }
  }, [cuelist.data]);

  // The row selection follows a cue focused elsewhere (and drops rows that are gone).
  useEffect(() => {
    setSelection((current) => {
      const kept = current.filter((id) => cueById.has(id));
      if (focus.cueId && cueById.has(focus.cueId) && !kept.includes(focus.cueId)) {
        return [focus.cueId];
      }
      return kept.length === current.length ? current : kept;
    });
  }, [focus.cueId, cueById]);

  const selectRows = (ids: string[], focusId?: string) => {
    setSelection(ids);
    const last = focusId ?? ids[ids.length - 1];
    if (last !== undefined && focus.cuelistId) cueFocus.focusCue(focus.cuelistId, last);
  };

  const fail = (error: unknown) => errorMessage(t, error);

  // ---- inline editing ---------------------------------------------------------------------

  const editor = useCellEditor<Col>({
    scroller,
    textOf: (id, col) => {
      const cue = cueById.get(id);
      return canEdit && cue ? textOf(cue, col) : null;
    },
    neighbour: (id, col, direction) => {
      let r = orderedIds.indexOf(id);
      let c = COLS.indexOf(col);
      for (;;) {
        c += direction;
        if (c < 0 || c >= COLS.length) {
          r += direction;
          c = direction > 0 ? 0 : COLS.length - 1;
        }
        const nextId = orderedIds[r];
        const nextCol = COLS[c];
        if (nextId === undefined || nextCol === undefined) return null;
        const cue = cueById.get(nextId);
        if (cue && textOf(cue, nextCol) !== null) return { rowId: nextId, col: nextCol };
      }
    },
    onMove: (cell: CellRef<Col>) => selectRows([cell.rowId]),
    apply: async (id, col, text) => {
      const cue = cueById.get(id);
      if (!cue) return null;
      try {
        if (col === 'number') {
          const number = parseCueNumber(text);
          if (number === null) return t('cueSheet.numberInvalid');
          await run(cueMove, { cueId: cue.id, number });
        } else if (col === 'name') {
          await run(cueUpdate, { cueId: cue.id, name: text.trim() });
        } else if (col === 'notes') {
          await run(cueUpdate, { cueId: cue.id, notes: text.trim() === '' ? null : text });
        } else if (col === 'wait') {
          const seconds = parseSeconds(text);
          if (seconds === null) return t('cueSheet.timeInvalid');
          const kind = cue.trigger.kind === 'wait' ? 'wait' : 'follow';
          await run(cueSetTiming, { cueId: cue.id, trigger: { kind, waitSec: seconds } });
        } else {
          const seconds = parseSeconds(text);
          if (seconds === null) return t('cueSheet.timeInvalid');
          await run(cueSetTiming, { cueId: cue.id, timing: { [TIMING_FIELD[col]]: seconds } });
        }
        return null;
      } catch (error) {
        return fail(error);
      }
    },
  });

  const guarded = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      setProblem(fail(error));
    } finally {
      setBusy(false);
    }
  };

  const addCue = (afterCueId?: string) =>
    guarded(async () => {
      if (!focus.cuelistId) return;
      setProblem(null);
      const created = await run(cueCreate, {
        cuelistId: focus.cuelistId,
        ...(afterCueId ? { afterCueId } : {}),
      });
      selectRows([created.id]);
      anchor.current = created.id;
    });

  const deleteSelected = () =>
    guarded(async () => {
      await run(cueDelete, { cueIds: selectedCues.map((c) => c.id) });
      setSelection([]);
      setDialog(null);
    });

  const setMode = (cue: CueRecord) =>
    guarded(async () => {
      setProblem(null);
      await run(cueSetMode, {
        cueId: cue.id,
        mode: cue.mode === 'blocked' ? 'tracking' : 'blocked',
      });
    });

  const setMark = (cue: CueRecord) =>
    guarded(async () => {
      setProblem(null);
      await run(cueUpdate, { cueId: cue.id, markEnabled: !cue.markEnabled });
    });

  const editTimecode = (cue: CueRecord) => {
    if (!cuelist.data) return;
    setProblem(null);
    setTimecodeTarget({
      cueId: cue.id,
      cueNumber: cue.number,
      frame: cue.trigger.kind === 'timecode' ? cue.trigger.frame : '',
      cuelist: { id: cuelist.data.id, timecode: cuelist.data.timecode },
    });
  };

  const setTriggerKind = (cue: CueRecord, kind: TriggerKind) =>
    guarded(async () => {
      setProblem(null);
      if (kind === 'timecode') {
        editTimecode(cue);
        return;
      }
      const trigger: CueTrigger =
        kind === 'go' ? { kind: 'go' } : { kind, waitSec: triggerWait(cue.trigger) ?? 0 };
      await run(cueSetTiming, { cueId: cue.id, trigger });
    });

  const setLink = (cue: CueRecord, cueId: string) =>
    guarded(async () => {
      setProblem(null);
      await run(cueUpdate, { cueId: cue.id, link: cueId === '' ? null : { cueId } });
    });

  // ---- selection and keys -----------------------------------------------------------------

  const onRowClick = (event: MouseEvent, id: string) => {
    const result = selectionAfterClick(
      selection,
      orderedIds,
      id,
      { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey },
      anchor.current,
    );
    anchor.current = result.anchor;
    selectRows(result.selection, id);
  };

  /** A click on a cell of the row that is already the only selected one starts editing it. */
  const onCellClick = (id: string, col: Col) => {
    if (canEdit && selection.length === 1 && selection[0] === id && focus.cueId === id) {
      editor.start(id, col);
    }
  };

  const ensureVisible = (id: string) => {
    const element = scroller.current?.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (element && 'scrollIntoView' in element) {
      (element as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
  };

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLButtonElement ||
      event.target instanceof HTMLSelectElement
    ) {
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const result = selectionAfterArrow(
          selection,
          orderedIds,
          event.key === 'ArrowDown' ? 1 : -1,
          event.shiftKey,
          anchor.current,
        );
        anchor.current = result.anchor;
        selectRows(result.selection, result.focus ?? undefined);
        if (result.focus) ensureVisible(result.focus);
        break;
      }
      case 'a':
      case 'A':
        if (mod) {
          event.preventDefault();
          selectRows([...orderedIds]);
        }
        break;
      case 'Enter':
      case 'F2': {
        const id = selection[selection.length - 1];
        if (canEdit && id !== undefined) {
          event.preventDefault();
          editor.start(id, 'name');
        }
        break;
      }
      case 'Delete':
        if (canEdit && selection.length > 0) {
          event.preventDefault();
          setDialog('delete');
        }
        break;
      case 'Escape':
        if (selection.length > 0) setSelection([]);
        break;
      default:
        break;
    }
  };

  // ---- render -----------------------------------------------------------------------------

  const loadError = cuelists.error ?? cuelist.error;
  const selectedCues = selection.flatMap((id) => cueById.get(id) ?? []);
  const focusedCue = focus.cueId ? (cueById.get(focus.cueId) ?? null) : null;

  let body;
  if (cuelists.isError || (cuelist.isError && focus.cuelistId)) {
    body = (
      <div className={panel.empty} role="alert">
        {loadError instanceof Error && 'code' in loadError && loadError.code === 'CONFLICT'
          ? t('cueSheet.noShow')
          : t('errors.loadFailed')}
      </div>
    );
  } else if (cuelists.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (!lists || lists.length === 0) {
    body = <div className={panel.empty}>{t('cueSheet.noCuelists')}</div>;
  } else if (cuelist.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (cues.length === 0) {
    body = (
      <div className={panel.empty}>
        <p>{canEdit ? t('cueSheet.emptyEdit') : t('cueSheet.emptyView')}</p>
        {canEdit ? (
          <div className={styles.emptyActions}>
            <Button variant="primary" size="touch" disabled={busy} onClick={() => void addCue()}>
              {t('cueSheet.addCue')}
            </Button>
            <Button size="touch" disabled={busy} onClick={() => setDialog('import')}>
              <ImportIcon size={16} />
              {t('pco.import.button')}
            </Button>
          </div>
        ) : null}
      </div>
    );
  } else {
    const otherCues = (id: string) => cues.filter((c) => c.id !== id);
    body = (
      <div
        ref={scroller}
        className={grid.scroller}
        role="grid"
        aria-label={t('cueSheet.tableLabel')}
        aria-multiselectable="true"
        aria-rowcount={cues.length + 1}
        tabIndex={0}
        onKeyDown={onGridKeyDown}
      >
        <div
          className={`${grid.grid} ${styles.grid} ${hasPending ? styles.gridReview : ''} ${hasTimecode ? styles.gridTimecode : ''}`}
        >
          <div className={`${grid.row} ${grid.head}`} role="row" aria-rowindex={1}>
            <div role="columnheader">{t('cueSheet.column.number')}</div>
            <div role="columnheader">{t('cueSheet.column.name')}</div>
            {hasPending ? <div role="columnheader">{t('cueSheet.column.review')}</div> : null}
            <div role="columnheader">{t('cueSheet.column.mode')}</div>
            <div role="columnheader" title={t('cueSheet.fxTitle')}>
              {t('cueSheet.column.fx')}
            </div>
            <div role="columnheader" className={grid.right}>
              {t('cueSheet.column.fadeIn')}
            </div>
            <div role="columnheader" className={grid.right}>
              {t('cueSheet.column.fadeOut')}
            </div>
            <div role="columnheader" className={grid.right}>
              {t('cueSheet.column.delayIn')}
            </div>
            <div role="columnheader" className={grid.right}>
              {t('cueSheet.column.delayOut')}
            </div>
            <div role="columnheader">{t('cueSheet.column.trigger')}</div>
            {hasTimecode ? (
              <div role="columnheader" title={t('cueSheet.timecodeTitle')}>
                {t('cueSheet.column.timecode')}
              </div>
            ) : null}
            <div role="columnheader" className={grid.right}>
              {t('cueSheet.column.wait')}
            </div>
            <div role="columnheader">{t('cueSheet.column.link')}</div>
            <div role="columnheader" title={t('cueSheet.markTitle')}>
              {t('cueSheet.column.mark')}
            </div>
            <div role="columnheader">{t('cueSheet.column.notes')}</div>
          </div>
          {cues.map((cue, index) => {
            const isSelected = selection.includes(cue.id);
            const isLive = active?.cueId === cue.id;
            const isNext =
              active !== null &&
              !isLive &&
              (active.nextCueId !== null
                ? active.nextCueId === cue.id
                : active.nextCueNumber === cue.number);
            const fading = isLive && active.progress < 1;
            const wait = triggerWait(cue.trigger);
            const modeLabel = t(`cueSheet.mode.${cue.mode}`);
            const review = reviewOf(cue);
            const pending = review?.status === 'pending' ? review : null;
            const removed = cue.externalRef !== undefined && isRemovedCue(cue.name);
            const cell = (col: Col, content: ReactNode, className = '') => (
              <div
                role="gridcell"
                className={`${canEdit ? grid.editable : ''} ${className}`}
                data-col={col}
                data-editing={editor.isEditing(cue.id, col) ? 'true' : undefined}
                onClick={() => onCellClick(cue.id, col)}
                onDoubleClick={() => editor.start(cue.id, col)}
              >
                {editor.isEditing(cue.id, col)
                  ? editor.input(cue.id, col, {
                      label: t('cueSheet.editing', {
                        field: t(`cueSheet.column.${col}`),
                        number: cue.number,
                      }),
                      inputMode: col === 'name' || col === 'notes' ? 'text' : 'decimal',
                      maxLength: col === 'notes' ? 5000 : col === 'name' ? 200 : 12,
                    })
                  : content}
              </div>
            );
            return (
              <div
                key={cue.id}
                className={`${grid.row} ${isSelected ? grid.selected : ''} ${isLive ? styles.live : ''} ${isNext ? styles.next : ''} ${removed ? styles.removed : ''}`}
                role="row"
                aria-rowindex={index + 2}
                aria-selected={isSelected}
                aria-current={isLive ? 'true' : undefined}
                data-live={isLive ? 'true' : undefined}
                data-next={isNext ? 'true' : undefined}
                data-pending={pending ? 'true' : undefined}
                data-removed={removed ? 'true' : undefined}
                data-fading={fading ? 'true' : undefined}
                title={
                  isLive ? t('cueSheet.liveTitle') : isNext ? t('cueSheet.nextTitle') : undefined
                }
                style={fading ? ({ '--progress': active.progress } as CSSProperties) : undefined}
                data-id={cue.id}
                data-number={cue.number}
                onClick={(event) => onRowClick(event, cue.id)}
              >
                {cell('number', cue.number, `${grid.mono} ${styles.number}`)}
                {cell(
                  'name',
                  <>
                    {pending ? <AiBadge review={pending} /> : null}
                    {cue.externalRef ? (
                      <span
                        className={styles.pcoLink}
                        data-testid="cue-pco-link"
                        title={t('pco.cue.linked')}
                        role="img"
                        aria-label={t('pco.cue.linked')}
                      >
                        <LinkIcon size={13} />
                      </span>
                    ) : null}
                    {removed ? (
                      <span className={styles.removedTag}>{t('pco.cue.removed')}</span>
                    ) : null}
                    {cue.name}
                  </>,
                )}
                {hasPending ? (
                  <div role="gridcell" data-col="review">
                    {pending && focus.cuelistId ? (
                      <ReviewButtons
                        cueNumber={cue.number}
                        target={{
                          cuelistId: focus.cuelistId,
                          cueId: cue.id,
                          cueNumber: cue.number,
                          isNew: pending.previous === null,
                        }}
                      />
                    ) : null}
                  </div>
                ) : null}
                <div role="gridcell">
                  <button
                    type="button"
                    className={`${styles.modeButton} ${cue.mode === 'tracking' ? styles.tracking : ''}`}
                    disabled={!canEdit || busy}
                    aria-label={t('cueSheet.modeToggle', {
                      number: cue.number,
                      mode: modeLabel,
                    })}
                    title={t('cueSheet.modeTitle')}
                    onClick={(event) => {
                      event.stopPropagation();
                      void setMode(cue);
                    }}
                  >
                    {modeLabel}
                  </button>
                </div>
                <div role="gridcell" data-col="fx" data-fx={cue.effects.length}>
                  {cue.effects.length > 0 || stopEffectsOf(cue).length > 0 ? (
                    <span className={styles.fx}>
                      {cue.effects.length > 0 ? (
                        <span
                          className={styles.fxBadge}
                          title={t('cueSheet.fx.title', { count: cue.effects.length })}
                        >
                          {t('cueSheet.fx.badge', { count: cue.effects.length })}
                        </span>
                      ) : null}
                      {stopEffectsOf(cue).length > 0 ? (
                        <span
                          className={`${styles.fxBadge} ${styles.fxStops}`}
                          title={t('cueSheet.fx.stopsTitle', { count: stopEffectsOf(cue).length })}
                        >
                          {t('cueSheet.fx.stops', { count: stopEffectsOf(cue).length })}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </div>
                {cell('fadeIn', formatSeconds(cue.timing.fadeInSec), `${grid.mono} ${grid.right}`)}
                {cell(
                  'fadeOut',
                  formatSeconds(cue.timing.fadeOutSec),
                  `${grid.mono} ${grid.right}`,
                )}
                {cell(
                  'delayIn',
                  formatSeconds(cue.timing.delayInSec),
                  `${grid.mono} ${grid.right}`,
                )}
                {cell(
                  'delayOut',
                  formatSeconds(cue.timing.delayOutSec),
                  `${grid.mono} ${grid.right}`,
                )}
                <div role="gridcell">
                  <select
                    className={grid.cellSelect}
                    value={cue.trigger.kind}
                    disabled={!canEdit || busy}
                    aria-label={t('cueSheet.triggerOf', { number: cue.number })}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) =>
                      void setTriggerKind(cue, event.target.value as TriggerKind)
                    }
                  >
                    <option value="go">{t('cueSheet.trigger.go')}</option>
                    <option value="follow">{t('cueSheet.trigger.follow')}</option>
                    <option value="wait">{t('cueSheet.trigger.wait')}</option>
                    <option value="timecode">{t('cueSheet.trigger.timecode')}</option>
                  </select>
                </div>
                {hasTimecode ? (
                  <div role="gridcell" data-col="timecode">
                    {cue.trigger.kind === 'timecode' ? (
                      <button
                        type="button"
                        className={tcStyles.tcChip}
                        disabled={!canEdit || busy}
                        aria-label={t('cueSheet.timecodeOf', {
                          number: cue.number,
                          frame: cue.trigger.frame,
                        })}
                        title={t('cueSheet.timecodeEdit')}
                        onClick={(event) => {
                          event.stopPropagation();
                          editTimecode(cue);
                        }}
                      >
                        <ClockIcon size={12} />
                        {cue.trigger.frame}
                      </button>
                    ) : (
                      <span className={grid.muted}>—</span>
                    )}
                  </div>
                ) : null}
                {cell(
                  'wait',
                  wait === null ? '—' : `${formatSeconds(wait)} s`,
                  `${grid.mono} ${grid.right}`,
                )}
                <div role="gridcell">
                  <select
                    className={grid.cellSelect}
                    value={cue.link?.cueId ?? ''}
                    disabled={!canEdit || busy}
                    aria-label={t('cueSheet.linkOf', { number: cue.number })}
                    onClick={(event) => event.stopPropagation()}
                    onChange={(event) => void setLink(cue, event.target.value)}
                  >
                    <option value="">{t('cueSheet.noLink')}</option>
                    {otherCues(cue.id).map((other) => (
                      <option key={other.id} value={other.id}>
                        {other.number}
                        {other.name ? ` ${other.name}` : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <div role="gridcell">
                  <button
                    type="button"
                    className={grid.toggle}
                    aria-pressed={cue.markEnabled}
                    disabled={!canEdit || busy}
                    aria-label={t('cueSheet.markOf', { number: cue.number })}
                    title={t('cueSheet.markTitle')}
                    onClick={(event) => {
                      event.stopPropagation();
                      void setMark(cue);
                    }}
                  >
                    {t('cueSheet.markShort')}
                  </button>
                </div>
                {cell('notes', cue.notes ?? '', grid.muted)}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const ready = Boolean(lists && lists.length > 0 && focus.cuelistId && !cuelist.isError);

  return (
    <div className={`${panel.root} ${styles.root}`} onKeyDown={history.onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('cueSheet.toolbar')}>
        <Field label={t('cueSheet.cuelist')} className={styles.cuelistPick}>
          <select
            className={controls.select}
            value={focus.cuelistId ?? ''}
            disabled={!lists || lists.length === 0}
            onChange={(event) => cueFocus.focusCuelist(event.target.value || null)}
          >
            {!focus.cuelistId ? <option value="">{t('cueSheet.pickCuelist')}</option> : null}
            {(lists ?? []).map((list) => (
              <option key={list.id} value={list.id}>
                {list.number} {list.name}
              </option>
            ))}
          </select>
        </Field>
        {canEdit && ready ? (
          <>
            <Button variant="primary" disabled={busy} onClick={() => void addCue()}>
              <PlusIcon size={16} />
              {t('cueSheet.addCue')}
            </Button>
            <Button
              disabled={busy || !focusedCue}
              title={t('cueSheet.insertAfterTitle')}
              onClick={() => focusedCue && void addCue(focusedCue.id)}
            >
              {t('cueSheet.insertAfter')}
            </Button>
            <Button
              variant="danger"
              disabled={busy || selectedCues.length === 0}
              onClick={() => setDialog('delete')}
            >
              <TrashIcon size={16} />
              {t('cueSheet.delete')}
            </Button>
            <Button disabled={busy || cues.length === 0} onClick={() => setDialog('renumber')}>
              <ListIcon size={16} />
              {t('cueSheet.renumber')}
            </Button>
            <span className={styles.divider} aria-hidden="true" />
            <HistoryButtons history={history} />
          </>
        ) : null}
        <span className={panel.spacer} />
        {ready && pcoRef ? (
          <>
            <PcoBadge externalRef={pcoRef} />
            {canEdit ? (
              <Button
                disabled={busy}
                title={t('pco.sync.openTitle')}
                onClick={() => setDialog('sync')}
              >
                <RefreshIcon size={16} />
                {t('pco.sync.button')}
              </Button>
            ) : null}
          </>
        ) : null}
        {ready ? (
          <span className={panel.muted} aria-live="polite">
            {t('cueSheet.summary', { count: cues.length, selected: selectedCues.length })}
          </span>
        ) : null}
      </div>
      {problem ? (
        <div className={styles.problem} role="alert">
          {problem}
        </div>
      ) : null}
      {canEdit && cues.length > 0 ? <p className={styles.hint}>{t('cueSheet.editHint')}</p> : null}
      {body}

      {canEdit ? (
        <>
          <ConfirmDialog
            open={dialog === 'delete'}
            onOpenChange={(open) => setDialog(open ? 'delete' : null)}
            title={t('cueSheet.deleteTitle', { count: selectedCues.length })}
            message={t('cueSheet.deleteMessage', {
              names:
                selectedCues
                  .slice(0, 5)
                  .map((c) => (c.name ? `${c.number} ${c.name}` : c.number))
                  .join(', ') +
                (selectedCues.length > 5
                  ? ` ${t('rig.andMore', { count: selectedCues.length - 5 })}`
                  : ''),
            })}
            confirmLabel={t('cueSheet.delete')}
            danger
            busy={busy}
            onConfirm={() => void deleteSelected()}
          />
          <PcoImportWizard
            open={dialog === 'import'}
            onOpenChange={(open) => setDialog(open ? 'import' : null)}
            initialCuelistId={focus.cuelistId}
          />
          <PcoSyncDialog
            cuelist={dialog === 'sync' && cuelist.data ? cuelist.data : null}
            onClose={() => setDialog(null)}
          />
          <TimecodeTriggerDialog target={timecodeTarget} onClose={() => setTimecodeTarget(null)} />
          <RenumberDialog
            open={dialog === 'renumber'}
            onOpenChange={(open) => setDialog(open ? 'renumber' : null)}
            cuelistId={focus.cuelistId}
            count={cues.length}
          />
        </>
      ) : null}
    </div>
  );
}

function RenumberDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cuelistId: string | null;
  count: number;
}) {
  const { t } = useTranslation();
  const run = useProgramRun();
  const [start, setStart] = useState('1');
  const [step, setStep] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (props.open) {
      setStart('1');
      setStep('1');
      setError(null);
    }
  }, [props.open]);

  const startNumber = parseCueNumber(start);
  const stepNumber = parseCueNumber(step);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!props.cuelistId || startNumber === null || stepNumber === null) return;
    setBusy(true);
    setError(null);
    try {
      await run(cueRenumber, {
        cuelistId: props.cuelistId,
        start: startNumber,
        step: stepNumber,
      });
      props.onOpenChange(false);
    } catch (e) {
      setError(errorMessage(t, e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t('cueSheet.renumberTitle')}
      description={t('cueSheet.renumberMessage', { count: props.count })}
    >
      <form className={dialogStyles.form} onSubmit={(event) => void submit(event)}>
        <Field
          label={t('cueSheet.renumberStart')}
          error={startNumber === null ? t('cueSheet.numberInvalid') : undefined}
        >
          <input
            className={controls.input}
            value={start}
            inputMode="decimal"
            autoFocus
            onChange={(event) => setStart(event.target.value)}
          />
        </Field>
        <Field
          label={t('cueSheet.renumberStep')}
          error={stepNumber === null ? t('cueSheet.numberInvalid') : undefined}
        >
          <input
            className={controls.input}
            value={step}
            inputMode="decimal"
            onChange={(event) => setStep(event.target.value)}
          />
        </Field>
        {error ? (
          <div className={controls.errorBanner} role="alert">
            {error}
          </div>
        ) : null}
        <div className={dialogStyles.footer}>
          <Button size="touch" onClick={() => props.onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            type="submit"
            disabled={busy || startNumber === null || stepNumber === null}
          >
            {t('cueSheet.renumber')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export const cueSheetPanel = definePanel({
  id: 'cueSheet',
  titleKey: 'cueSheet.panelTitle',
  descriptionKey: 'cueSheet.panelDescription',
  icon: ListIcon,
  component: CueSheetPanel,
  permission: 'program.edit',
  singleton: true,
});
