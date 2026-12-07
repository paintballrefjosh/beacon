import {
  cueCreate,
  cueDelete,
  cueMove,
  cuePaste,
  cuePasteValues,
  cueRenumber,
  cueSetMode,
  cueSetTiming,
  cueUpdate,
  cuelistBack,
  cuelistPause,
  cuelistGo,
  cuelistRelease,
} from '@beacon/core';
import type { CueRecord, CueTrigger } from '@beacon/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { HistoryButtons, useProgramHistory } from '../api/history.js';
import { useActiveCue, useLeavingCue } from '../api/playback.js';
import { useCuelist, useProgramRun } from '../api/program.js';
import { useCommand } from '../api/use-command.js';
import { stopEffectsOf } from '../api/effects-contract.js';
import { reviewOf } from '../api/review-model.js';
import { useCan, useMe } from '../api/session.js';
import { useShowLock } from '../api/show-lock.js';
import { errorMessage } from '../lib/errors.js';
import { formatSeconds, parseCueNumber, parseSeconds, triggerWait } from '../lib/cue-format.js';
import { buildLivePaste, buildPaste, clipFrom, planMove, planStep } from '../lib/cue-clipboard.js';
import type { PasteParts } from '../lib/cue-clipboard.js';
import { selectionAfterArrow, selectionAfterClick } from '../lib/patch-rows.js';
import { useWatchChanges } from '../state/change-watch.js';
import { cueClipboard, useCueClipboard } from '../state/cue-clipboard.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { fixtureClipboard } from '../state/fixture-clipboard.js';
import { editTarget } from '../state/edit-target.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { ConfirmDialog, Modal } from '../ui/dialog.js';
import dialogStyles from '../ui/dialog.module.css';
import { Field } from '../ui/field.js';
import { HelpTip } from '../ui/help-tip.js';
import { PlusIcon, RefreshIcon } from '../ui/icons.js';
import { ClockIcon, ImportIcon, LinkIcon } from '../ui/m8-icons.js';
import panel from '../ui/panel.module.css';
import { BackIcon, ListIcon, PauseIcon, PlayIcon, StopIcon } from '../ui/program-icons.js';
import { TrashIcon } from '../ui/rig-icons.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { countValues } from '../lib/fixture-clipboard.js';
import { useCellEditor } from './cell-editor.js';
import { CueFill } from './cue-fill.js';
import type { CueFillState } from './cue-fill.js';
import { dropPositionOf, interactionProps } from './cue-dnd.js';
import type { CueInteraction, DropPosition } from './cue-dnd.js';
import { CueEditDialog } from './cue-edit-dialog.js';
import type { CueEditTarget } from './cue-edit-dialog.js';
import { CueStrip } from './cue-strip.js';
import type { CellRef } from './cell-editor.js';
import grid from './grid.module.css';
import { useOpenPanel } from './open-panel.js';
import { PasteSpecialDialog } from './paste-special-dialog.js';
import { PcoImportWizard } from './pco-import-wizard.js';
import { PcoBadge, PcoSyncDialog, isRemovedCue } from './pco-sync.js';
import { AiBadge, ReviewButtons } from './review-ui.js';
import { TimecodeTriggerDialog } from './timecode-trigger-dialog.js';
import type { TimecodeTriggerTarget } from './timecode-trigger-dialog.js';
import styles from './cue-sheet.module.css';
import tcStyles from './timecode.module.css';

type Col = 'number' | 'name' | 'fade' | 'wait' | 'notes';
const COLS: readonly Col[] = ['number', 'name', 'fade', 'wait', 'notes'];

/** The columns that have help text (`cueSheet.help.*`). */
type HelpKey = Col | 'review' | 'mode' | 'fx' | 'trigger' | 'timecode' | 'link' | 'mark';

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
      return formatSeconds(cue.timing.fadeSec);
  }
}

export type Layout = 'vertical' | 'horizontal';

/** Column header help: the label with an explanation on hover, focus and tap. */
function Head(props: { label: string; help: string }) {
  return <HelpTip text={props.help}>{props.label}</HelpTip>;
}

export interface CueSheetViewProps {
  /** The cuelist this tab shows. */
  cuelistId: string;
  layout: Layout;
  onLayout: (layout: Layout) => void;
}

/**
 * The cues of one cuelist as a spreadsheet or a horizontal strip (SPEC §10.2), with the
 * cuelist's transport. It is the body of one tab of the Cuelists panel; the cuelist is chosen by
 * the tab, so there is no cuelist picker here.
 */
export function CueSheetView(props: CueSheetViewProps) {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const canRun = can('playback.run');
  const lock = useShowLock();
  // Show Lock keeps the programming as it is: nothing below changes a cue while it is on.
  const editable = canEdit && !lock.locked;
  const me = useMe();
  const clip = useCueClipboard(me.actor.id);
  const run = useProgramRun();
  const toast = useToast();
  const history = useProgramHistory();
  const focus = useCueFocus();
  const cuelistId = props.cuelistId;
  const cuelist = useCuelist(cuelistId);
  const active = useActiveCue(cuelistId);
  const leaving = useLeavingCue(cuelistId);
  const openPanel = useOpenPanel();
  const { layout, onLayout: chooseLayout } = props;
  const go = useCommand(cuelistGo);
  const back = useCommand(cuelistBack);
  const pause = useCommand(cuelistPause);
  const release = useCommand(cuelistRelease);
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [dialog, setDialog] = useState<'delete' | 'renumber' | 'import' | 'sync' | null>(null);
  const [timecodeTarget, setTimecodeTarget] = useState<TimecodeTriggerTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; cueId: string } | null>(null);
  /** The cue open in the Edit dialog (right-click, Edit…). */
  const [editingCue, setEditingCue] = useState<CueEditTarget | null>(null);
  const [pasteSpecial, setPasteSpecial] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; position: DropPosition } | null>(null);
  /** A move that found no free number between its new neighbours (asks to renumber first). */
  const [blockedMove, setBlockedMove] = useState<{
    cueId: string;
    targetId: string;
    position: DropPosition;
  } | null>(null);
  // Errors of toolbar and toggle actions have no cell to sit next to: show them as a banner.
  const [problem, setProblem] = useState<string | null>(null);
  const anchor = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const detachViewport = useRef<(() => void) | null>(null);
  /**
   * The table is wider than most panels, so the GO fill is drawn across the visible part of a row
   * (see `.grid [data-testid='cue-fill']`): the scroller publishes its scroll offset and width.
   */
  const attachScroller = useCallback((element: HTMLDivElement | null) => {
    scroller.current = element;
    detachViewport.current?.();
    detachViewport.current = null;
    if (!element) return;
    const update = () => {
      element.style.setProperty('--view-left', `${element.scrollLeft}px`);
      element.style.setProperty('--view-width', `${element.clientWidth}px`);
    };
    update();
    element.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(element);
    detachViewport.current = () => {
      element.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, []);
  /** The column of the cell last clicked: Enter / F2 edits that one. */
  const editCol = useRef<Col>('name');

  useWatchChanges({ entity: 'cue', cuelistId });
  useWatchChanges({ entity: 'cuelist', id: cuelistId });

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

  // A cuelist tab that comes to the front with no cue selected selects its first cue, so the
  // edit target is that cue ("→ Cue 1") and not Live (SPEC §5.4). It runs once per visit: later
  // changes to the selection are the user's, and a cue already focused elsewhere is kept.
  const defaulted = useRef(false);
  useEffect(() => {
    if (defaulted.current || !cuelist.data) return;
    defaulted.current = true;
    const first = cuelist.data.cues[0];
    if (!first || selection.length > 0) return;
    if (focus.cuelistId === cuelistId && focus.cueId && cueById.has(focus.cueId)) return;
    selectRows([first.id]);
  }, [cuelist.data]);

  // The selected rows are the edit target of the value controls (2D Plan, Programmer, ...):
  // exactly one cue means edits go into it. Leaving the tab hands the target back.
  useEffect(() => {
    editTarget.setCues(cuelistId, selection);
  }, [cuelistId, selection]);
  useEffect(() => () => editTarget.clearCues(cuelistId), [cuelistId]);

  const selectRows = (ids: string[], focusId?: string) => {
    setSelection(ids);
    const last = focusId ?? ids[ids.length - 1];
    if (last !== undefined) cueFocus.focusCue(cuelistId, last);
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
          await run(cueSetTiming, { cueId: cue.id, timing: { fadeSec: seconds } });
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
      setProblem(null);
      const created = await run(cueCreate, {
        cuelistId,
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

  /** Editing starts on a double-click (or Enter / F2): a click only selects the row. */
  const startEdit = (id: string, col: Col) => {
    editCol.current = col;
    editor.start(id, col);
  };

  /** Enter / F2: edit the cell last clicked, or the name when that cell cannot be edited. */
  const editSelected = (id: string) => {
    const cue = cueById.get(id);
    const col = cue && textOf(cue, editCol.current) !== null ? editCol.current : 'name';
    editor.start(id, col);
  };

  const ensureVisible = (id: string, options: ScrollIntoViewOptions = {}) => {
    const element = scroller.current?.querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (element && 'scrollIntoView' in element) {
      (element as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest', ...options });
    }
  };

  // The strip follows the running cue: bring its card into view whenever the cue changes.
  const liveCueId = active?.cueId ?? null;
  // The selection follows playback (SPEC §10.2): when the selected cue was the running one, the
  // next running cue becomes the selection. A later cue that is selected stays selected until it
  // runs, and follows from then on; selecting another cue stops the following.
  const previousLive = useRef(liveCueId);
  useEffect(() => {
    const before = previousLive.current;
    previousLive.current = liveCueId;
    if (!before || !liveCueId || before === liveCueId || !cueById.has(liveCueId)) return;
    if (selection.length === 1 && selection[0] === before) selectRows([liveCueId]);
  }, [liveCueId]);
  useEffect(() => {
    if (layout === 'horizontal' && liveCueId) {
      ensureVisible(liveCueId, { inline: 'center', behavior: 'smooth' });
    }
  }, [layout, liveCueId, cues]);

  /**
   * Open a cue's Edit dialog, as the menu's Edit… does (read only without permission or with
   * Show Lock on): a double-click (or Enter / F2) on a card, or a double-click on a part of a
   * table row that is not edited in place.
   */
  const openCue = (id: string) => {
    selectRows([id]);
    anchor.current = id;
    setEditingCue({ cuelistId, cueId: id });
  };

  const onRowDoubleClick = (event: MouseEvent, cue: CueRecord) => {
    const target = event.target as Element;
    if (target.closest('button, select, input, textarea, a')) return;
    const col = target.closest('[data-col]')?.getAttribute('data-col') as Col | null | undefined;
    // A cell that can be edited in place keeps its own double-click.
    if (canEdit && col && COLS.includes(col) && textOf(cue, col) !== null) return;
    openCue(cue.id);
  };

  // ---- copy, cut, paste, duplicate, insert, move ----------------------------------------

  /** Were fixture settings copied (Ctrl+C on fixtures) after the cues on the clipboard? */
  const fixtureCopiedLater = () =>
    fixtureClipboard.copiedAt(me.actor.id) > cueClipboard.copiedAt(me.actor.id);

  /** The selected cues in cuelist order. */
  const pickedCues = () => cues.filter((cue) => selection.includes(cue.id));

  const copySelected = () => {
    const picked = pickedCues();
    if (picked.length > 0) cueClipboard.set(me.actor.id, clipFrom(picked));
  };

  /** Cut = copy, then delete (one undo step brings the cues back, and the clipboard keeps them). */
  const cutSelected = () =>
    guarded(async () => {
      const picked = pickedCues();
      if (!editable || picked.length === 0) return;
      cueClipboard.set(me.actor.id, clipFrom(picked));
      await run(cueDelete, { cueIds: picked.map((c) => c.id) });
      setSelection([]);
    });

  const selectCreated = (created: readonly CueRecord[]) => {
    const first = created[0];
    if (!first) return;
    selectRows(created.map((c) => c.id));
    anchor.current = first.id;
  };

  /** Paste (everything, as new cues after the selection) or Paste Special (some parts). */
  const pasteClip = (parts: PasteParts | null) =>
    guarded(async () => {
      if (!editable || !clip) return;
      setProblem(null);
      const picked = pickedCues();
      if (clip.live) {
        // Values copied from Live: merged into the selected cues, or a new cue when none is.
        const plan = buildLivePaste({
          cuelistId,
          clip,
          parts,
          targets: [],
          selected: picked,
          afterCueId: picked.at(-1)?.id ?? null,
        });
        setPasteSpecial(false);
        if (!plan) return;
        const count = countValues(clip.cues[0]?.cue.values ?? {});
        if (plan.kind === 'merge') {
          const out = await run(cuePasteValues, plan.input);
          toast.push({
            kind: 'success',
            durationMs: BRIEF_TOAST_MS,
            message: t('cueMenu.pastedValues', {
              values: t('live.valueCount', { count: out.applied / plan.input.cueIds.length }),
              cues: t('cueMenu.cueCount', { count: plan.input.cueIds.length }),
            }),
          });
        } else {
          selectCreated((await run(cuePaste, plan.input)).created);
          toast.push({
            kind: 'success',
            durationMs: BRIEF_TOAST_MS,
            message: t('cueMenu.pastedLiveNew', { values: t('live.valueCount', { count }) }),
          });
        }
        return;
      }
      const input = buildPaste({
        cuelistId,
        clip,
        parts,
        targets: parts === null ? [] : picked,
        afterCueId: picked.at(-1)?.id ?? null,
      });
      setPasteSpecial(false);
      if (!input) return;
      selectCreated((await run(cuePaste, input)).created);
    });

  const duplicateSelected = () =>
    guarded(async () => {
      const picked = pickedCues();
      const last = picked.at(-1);
      if (!editable || !last) return;
      setProblem(null);
      const input = buildPaste({
        cuelistId,
        clip: clipFrom(picked),
        parts: null,
        targets: [],
        afterCueId: last.id,
      });
      if (input) selectCreated((await run(cuePaste, input)).created);
    });

  const insertCue = (where: 'before' | 'after') =>
    guarded(async () => {
      const picked = pickedCues();
      const anchorCue = where === 'before' ? picked[0] : picked.at(-1);
      if (!editable || !anchorCue) return;
      setProblem(null);
      const before = cues[cues.indexOf(anchorCue) - 1];
      const created = await run(cueCreate, {
        cuelistId,
        ...(where === 'after'
          ? { afterCueId: anchorCue.id }
          : before
            ? { afterCueId: before.id }
            : { atStart: true }),
      });
      selectRows([created.id]);
      anchor.current = created.id;
    });

  /** Drop or step a cue between its new neighbours; ask first when there is no number to give. */
  const moveCue = (cueId: string, targetId: string, position: DropPosition) =>
    guarded(async () => {
      if (!editable) return;
      setProblem(null);
      const plan = planMove(cues, cueId, targetId, position);
      if (plan.unchanged) return;
      if (plan.number === null) {
        setBlockedMove({ cueId, targetId, position });
        return;
      }
      await run(cueMove, { cueId, number: plan.number });
      selectRows([cueId]);
      anchor.current = cueId;
    });

  const renumberThenMove = () =>
    guarded(async () => {
      const move = blockedMove;
      setBlockedMove(null);
      if (!move) return;
      await run(cueRenumber, { cuelistId });
      const renumbered = cues.map((cue, index) => ({ id: cue.id, number: String(index + 1) }));
      const plan = planMove(renumbered, move.cueId, move.targetId, move.position);
      if (plan.number !== null) await run(cueMove, { cueId: move.cueId, number: plan.number });
      selectRows([move.cueId]);
    });

  const stepSelected = (direction: -1 | 1) => {
    const id = selection.at(-1);
    const step = id === undefined ? null : planStep(cues, id, direction);
    if (id !== undefined && step) void moveCue(id, step.targetId, step.position);
  };

  const closeMenu = useCallback(() => {
    setMenu(null);
    scroller.current?.focus();
  }, []);

  const interaction: CueInteraction = {
    canDrag: editable && editor.editing === null && !busy,
    dragging,
    over,
    onDragStart: (id, event) => {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', id);
      setDragging(id);
    },
    onDragOver: (id, event) => {
      if (dragging === null || dragging === id) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const position = dropPositionOf(event, layout === 'horizontal');
      setOver((current) =>
        current?.id === id && current.position === position ? current : { id, position },
      );
    },
    onDrop: (id, event) => {
      event.preventDefault();
      const moved = dragging;
      const position =
        over?.id === id ? over.position : dropPositionOf(event, layout === 'horizontal');
      setDragging(null);
      setOver(null);
      if (moved !== null && moved !== id) void moveCue(moved, id, position);
    },
    onDragEnd: () => {
      setDragging(null);
      setOver(null);
    },
    onContextMenu: (id, event) => {
      event.preventDefault();
      if (!selection.includes(id)) {
        selectRows([id]);
        anchor.current = id;
      }
      setMenu({ x: event.clientX, y: event.clientY, cueId: id });
    },
  };

  const menuItems: ContextMenuItem[] = [
    {
      id: 'edit',
      label: t('cueMenu.edit'),
      onSelect: () => {
        if (menu) setEditingCue({ cuelistId, cueId: menu.cueId });
      },
    },
    {
      id: 'openEditor',
      label: t('cueMenu.openEditor'),
      disabled: !canEdit,
      onSelect: () => {
        if (!menu) return;
        selectRows([menu.cueId]);
        anchor.current = menu.cueId;
        openPanel('cueEditor');
      },
    },
    {
      id: 'copy',
      label: t('cueMenu.copy'),
      separatorBefore: true,
      shortcut: 'Ctrl+C',
      disabled: selection.length === 0,
      onSelect: copySelected,
    },
    {
      id: 'cut',
      label: t('cueMenu.cut'),
      shortcut: 'Ctrl+X',
      disabled: !editable || selection.length === 0,
      onSelect: () => void cutSelected(),
    },
    {
      id: 'paste',
      label: t('cueMenu.paste'),
      shortcut: 'Ctrl+V',
      disabled: !editable || !clip,
      onSelect: () => void pasteClip(null),
    },
    {
      id: 'pasteSpecial',
      label: t('cueMenu.pasteSpecial'),
      shortcut: 'Ctrl+Shift+V',
      disabled: !editable || !clip,
      onSelect: () => setPasteSpecial(true),
    },
    {
      id: 'delete',
      label: t('cueMenu.delete'),
      shortcut: 'Del',
      disabled: !editable || selection.length === 0,
      onSelect: () => setDialog('delete'),
    },
    {
      id: 'insertBefore',
      label: t('cueMenu.insertBefore'),
      separatorBefore: true,
      disabled: !editable || selection.length === 0,
      onSelect: () => void insertCue('before'),
    },
    {
      id: 'insertAfter',
      label: t('cueMenu.insertAfter'),
      disabled: !editable || selection.length === 0,
      onSelect: () => void insertCue('after'),
    },
    {
      id: 'duplicate',
      label: t('cueMenu.duplicate'),
      disabled: !editable || selection.length === 0,
      onSelect: () => void duplicateSelected(),
    },
  ];

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLButtonElement ||
      event.target instanceof HTMLSelectElement
    ) {
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    const horizontal = layout === 'horizontal';
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'ArrowRight':
      case 'ArrowLeft': {
        // The table moves with up and down; the strip with left and right (and up and down).
        if (!horizontal && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) break;
        event.preventDefault();
        // Alt + arrow moves the cue itself one place (and renumbers it between its neighbours).
        if (event.altKey && !mod) {
          if (editable)
            stepSelected(event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1);
          break;
        }
        const result = selectionAfterArrow(
          selection,
          orderedIds,
          event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1,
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
      case 'c':
      case 'C':
        // With no cue selected the key is left to the fixture copy (Ctrl+C on the fixtures).
        if (mod && !event.altKey && selection.length > 0) {
          event.preventDefault();
          copySelected();
        }
        break;
      case 'x':
      case 'X':
        if (mod && !event.altKey && editable) {
          event.preventDefault();
          void cutSelected();
        }
        break;
      case 'v':
      case 'V':
        // Fixture settings copied after the cues are pasted by the fixture paste, not here.
        if (mod && !event.altKey && canEdit && lock.locked && clip && !fixtureCopiedLater()) {
          // Show Lock blocks the paste: say so instead of doing nothing.
          event.preventDefault();
          toast.push({ kind: 'info', durationMs: BRIEF_TOAST_MS, message: t('editTarget.locked') });
          break;
        }
        if (mod && !event.altKey && editable && clip && !fixtureCopiedLater()) {
          event.preventDefault();
          if (event.shiftKey) {
            if (clip) setPasteSpecial(true);
          } else {
            void pasteClip(null);
          }
        }
        break;
      case 'Enter':
      case 'F2': {
        const id = selection[selection.length - 1];
        if (id !== undefined && (horizontal || canEdit)) {
          event.preventDefault();
          if (horizontal) openCue(id);
          else editSelected(id);
        }
        break;
      }
      case 'Delete':
        if (editable && selection.length > 0) {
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

  const loadError = cuelist.error;
  const selectedCues = selection.flatMap((id) => cueById.get(id) ?? []);
  const focusedCue = focus.cueId ? (cueById.get(focus.cueId) ?? null) : null;

  const isLiveCue = (cue: CueRecord) => active?.cueId === cue.id;
  const isNextCue = (cue: CueRecord) =>
    active !== null &&
    !isLiveCue(cue) &&
    (active.nextCueId !== null ? active.nextCueId === cue.id : active.nextCueNumber === cue.number);
  /**
   * What each cue's background shows: a GO fills the running cue while it fades; every cue before
   * it (and the running one once its fade is over, or when a Back landed on it) is solid green; a
   * release drains the released cue (and the green before it); a Back recedes the cue it left.
   */
  const fills = new Map<string, CueFillState>();
  const paused = active?.paused ?? leaving?.paused ?? false;
  const activeIndex = active
    ? cues.findIndex((c) =>
        active.cueId !== null ? c.id === active.cueId : c.number === active.cueNumber,
      )
    : -1;
  for (let i = 0; i < activeIndex; i++) fills.set(cues[i]!.id, { kind: 'done', progress: 1 });
  if (active && activeIndex >= 0) {
    const live = cues[activeIndex]!;
    fills.set(
      live.id,
      active.backing
        ? { kind: 'done', progress: 1, paused }
        : { kind: 'in', progress: active.progress, paused },
    );
  }
  if (leaving) {
    const leavingIndex = cues.findIndex((c) =>
      leaving.cueId !== null ? c.id === leaving.cueId : c.number === leaving.cueNumber,
    );
    if (leavingIndex >= 0) {
      const fade = { progress: leaving.progress, from: leaving.from, paused: leaving.paused };
      if (leaving.kind === 'back') {
        fills.set(cues[leavingIndex]!.id, { kind: 'back', ...fade });
      } else {
        // The released cue drains (striped); the green of the cues before it recedes with it.
        for (let i = 0; i < leavingIndex; i++) {
          fills.set(cues[i]!.id, { kind: 'back', ...fade, from: 1 });
        }
        fills.set(cues[leavingIndex]!.id, { kind: 'out', ...fade });
      }
    }
  }
  const fillOf = (cue: CueRecord): CueFillState | null => fills.get(cue.id) ?? null;

  let body;
  if (cuelist.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {loadError instanceof Error && 'code' in loadError && loadError.code === 'CONFLICT'
          ? t('cueSheet.noShow')
          : t('errors.loadFailed')}
      </div>
    );
  } else if (cuelist.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (cues.length === 0) {
    body = (
      <div className={panel.empty} tabIndex={0} data-cue-keys="true" onKeyDown={onGridKeyDown}>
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
  } else if (layout === 'horizontal') {
    body = (
      <CueStrip
        cues={cues}
        selection={selection}
        scroller={scroller}
        label={t('cueSheet.strip.label')}
        isLive={isLiveCue}
        isNext={isNextCue}
        isRemoved={(cue) => cue.externalRef !== undefined && isRemovedCue(cue.name)}
        fillOf={fillOf}
        onCardClick={onRowClick}
        onOpen={openCue}
        onKeyDown={onGridKeyDown}
        interaction={interaction}
      />
    );
  } else {
    const otherCues = (id: string) => cues.filter((c) => c.id !== id);
    /** A column header: the label opens a plain-language explanation of the column. */
    const head = (key: HelpKey, label: string, className = '') => (
      <div role="columnheader" className={className} data-head={key}>
        <Head label={label} help={t(`cueSheet.help.${key}`)} />
      </div>
    );
    body = (
      <div
        ref={attachScroller}
        className={grid.scroller}
        role="grid"
        data-cue-keys="true"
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
            {head('number', t('cueSheet.column.number'))}
            {head('name', t('cueSheet.column.name'))}
            {hasPending ? head('review', t('cueSheet.column.review')) : null}
            {head('mode', t('cueSheet.column.mode'))}
            {head('fx', t('cueSheet.column.fx'))}
            {head('fade', t('cueSheet.column.fade'), grid.right)}
            {head('trigger', t('cueSheet.column.trigger'))}
            {hasTimecode ? head('timecode', t('cueSheet.column.timecode')) : null}
            {head('wait', t('cueSheet.column.wait'), grid.right)}
            {head('link', t('cueSheet.column.link'))}
            {head('mark', t('cueSheet.column.mark'))}
            {head('notes', t('cueSheet.column.notes'))}
          </div>
          {cues.map((cue, index) => {
            const isSelected = selection.includes(cue.id);
            const isLive = isLiveCue(cue);
            const isNext = isNextCue(cue);
            const fill = fillOf(cue);
            const fading = fill !== null && fill.progress < 1;
            const isDone = fill?.kind === 'done' && !isLive;
            const isReleasing = fill?.kind === 'out';
            const isPaused = isLive && paused;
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
                onClick={() => {
                  editCol.current = col;
                }}
                onDoubleClick={() => startEdit(cue.id, col)}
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
                className={`${grid.row} ${styles.cueRow} ${isSelected ? styles.selected : ''} ${isLive ? styles.live : ''} ${isDone ? styles.done : ''} ${isNext ? styles.next : ''} ${isReleasing ? styles.releasing : ''} ${fill?.kind === 'back' ? styles.receding : ''} ${removed ? styles.removed : ''}`}
                role="row"
                aria-rowindex={index + 2}
                aria-selected={isSelected}
                aria-current={isLive ? 'true' : undefined}
                data-live={isLive ? 'true' : undefined}
                data-next={isNext ? 'true' : undefined}
                data-pending={pending ? 'true' : undefined}
                data-removed={removed ? 'true' : undefined}
                data-releasing={isReleasing ? 'true' : undefined}
                data-done={isDone ? 'true' : undefined}
                data-receding={fill?.kind === 'back' ? 'true' : undefined}
                data-paused={isPaused ? 'true' : undefined}
                data-fading={fading ? 'true' : undefined}
                title={
                  isLive ? t('cueSheet.liveTitle') : isNext ? t('cueSheet.nextTitle') : undefined
                }
                data-id={cue.id}
                data-number={cue.number}
                onClick={(event) => onRowClick(event, cue.id)}
                onDoubleClick={(event) => onRowDoubleClick(event, cue)}
                {...interactionProps(interaction, cue.id)}
              >
                {fill ? <CueFill fill={fill} /> : null}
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
                    {isPaused ? (
                      <span className={styles.pausedTag} data-testid="cue-paused">
                        {t('cueSheet.strip.paused')}
                      </span>
                    ) : null}
                    {cue.name}
                  </>,
                )}
                {hasPending ? (
                  <div role="gridcell" data-col="review">
                    {pending ? (
                      <ReviewButtons
                        cueNumber={cue.number}
                        target={{
                          cuelistId,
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
                {cell('fade', formatSeconds(cue.timing.fadeSec), `${grid.mono} ${grid.right}`)}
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

  const ready = Boolean(cuelist.data && !cuelist.isError);
  const cuelistName = cuelist.data?.name ?? '';

  /** Pressing a transport button also points the rest of the workspace at this cuelist. */
  const transport = (kind: 'go' | 'back' | 'pause' | 'release') => {
    cueFocus.focusCuelist(cuelistId);
    const input = { cuelistId };
    if (kind === 'go') go.mutate(input);
    else if (kind === 'back') back.mutate(input);
    else if (kind === 'pause') pause.mutate(input);
    else release.mutate(input);
  };

  return (
    <div className={`${panel.root} ${styles.root}`} onKeyDown={history.onKeyDown}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('cueSheet.toolbar')}>
        {canRun ? (
          <div
            className={styles.transport}
            role="group"
            aria-label={t('cuelists.transport', { name: cuelistName })}
          >
            <Button
              disabled={!ready}
              aria-label={t('cuelists.backOf', { name: cuelistName })}
              onClick={() => transport('back')}
            >
              <BackIcon size={16} />
              {t('cuelists.back')}
            </Button>
            <Button
              variant="primary"
              className={styles.go}
              disabled={!ready}
              aria-label={t('cuelists.goOf', { name: cuelistName })}
              onClick={() => transport('go')}
            >
              <PlayIcon size={18} />
              {t('cuelists.go')}
            </Button>
            <Button
              disabled={!ready || !(active || leaving)}
              aria-label={
                paused
                  ? t('cuelists.resumeOf', { name: cuelistName })
                  : t('cuelists.pauseOf', { name: cuelistName })
              }
              aria-pressed={paused}
              className={paused ? styles.pausedButton : undefined}
              title={t('cuelists.pauseTitle')}
              onClick={() => transport('pause')}
            >
              {paused ? <PlayIcon size={16} /> : <PauseIcon size={16} />}
              {paused ? t('cuelists.resume') : t('cuelists.pause')}
            </Button>
            <Button
              disabled={!ready}
              aria-label={t('cuelists.releaseOf', { name: cuelistName })}
              onClick={() => transport('release')}
            >
              <StopIcon size={16} />
              {t('cuelists.release')}
            </Button>
          </div>
        ) : null}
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
          </>
        ) : null}
        <span className={`${panel.spacer} ${styles.spacer}`} />
        {canEdit && ready ? <HistoryButtons history={history} /> : null}
        {ready ? (
          <div className={styles.layoutToggle} role="group" aria-label={t('cueSheet.layout.label')}>
            {(['vertical', 'horizontal'] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                className={styles.layoutButton}
                aria-pressed={layout === choice}
                title={t(`cueSheet.layout.${choice}Title`)}
                onClick={() => chooseLayout(choice)}
              >
                {t(`cueSheet.layout.${choice}`)}
              </button>
            ))}
          </div>
        ) : null}
        {ready && cuelist.data?.timecode?.enabled ? (
          <span
            className={tcStyles.tcBadge}
            data-testid="timecode-badge"
            title={t('timecode.cuelist.badgeTitle', { source: cuelist.data.timecode.source })}
          >
            <ClockIcon size={12} />
            {t('timecode.cuelist.badge')}
          </span>
        ) : null}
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
      {canEdit && cues.length > 0 ? (
        <p className={styles.hint}>
          {layout === 'horizontal' ? t('cueSheet.editHintStrip') : t('cueSheet.editHint')}
        </p>
      ) : null}
      {body}

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={t('cueMenu.label')}
          items={menuItems}
          onClose={closeMenu}
        />
      ) : null}
      <CueEditDialog
        target={editingCue}
        editable={editable}
        onClose={() => setEditingCue(null)}
        onCloseAutoFocus={(event) => {
          // Back to the cues, so the arrow keys and Enter carry on from the same cue.
          event.preventDefault();
          scroller.current?.focus();
        }}
      />
      {canEdit ? (
        <>
          <PasteSpecialDialog
            open={pasteSpecial && clip !== null}
            onOpenChange={setPasteSpecial}
            copied={clip?.cues.length ?? 0}
            live={clip?.live === true}
            targets={selectedCues.length}
            busy={busy}
            onPaste={(parts) => void pasteClip(parts)}
            onClosed={() => scroller.current?.focus()}
          />
          <ConfirmDialog
            open={blockedMove !== null}
            onOpenChange={(open) => {
              if (!open) setBlockedMove(null);
            }}
            title={t('cueMenu.noRoomTitle')}
            message={t('cueMenu.noRoomMessage')}
            confirmLabel={t('cueMenu.noRoomConfirm')}
            busy={busy}
            onConfirm={() => void renumberThenMove()}
          />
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
            initialCuelistId={cuelistId}
          />
          <PcoSyncDialog
            cuelist={dialog === 'sync' && cuelist.data ? cuelist.data : null}
            onClose={() => setDialog(null)}
          />
          <TimecodeTriggerDialog target={timecodeTarget} onClose={() => setTimecodeTarget(null)} />
          <RenumberDialog
            open={dialog === 'renumber'}
            onOpenChange={(open) => setDialog(open ? 'renumber' : null)}
            cuelistId={cuelistId}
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
