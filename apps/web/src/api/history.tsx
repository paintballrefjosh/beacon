import { redo as redoCommand, undo as undoCommand } from '@beacon/core';
import { useCallback, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../lib/errors.js';
import { actionForEvent, useShortcutBindings } from '../state/shortcut-registry.js';
import { Button } from '../ui/button.js';
import { RedoIcon, UndoIcon } from '../ui/rig-icons.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { useProgramRun } from './program.js';
import { useHistory } from './rig.js';
import { useCan, useMe } from './session.js';

/** Input types that take no typed text: Ctrl+Z on them is the show's undo, not text undo. */
const NON_TEXT_INPUTS = new Set([
  'range',
  'checkbox',
  'radio',
  'color',
  'button',
  'submit',
  'reset',
]);

/**
 * Focus is in a place where the browser's own text undo should win: a text box, a text area or
 * an editable element. Sliders, checkboxes, colour inputs and selects are not (so Ctrl+Z after
 * dragging an intensity fader undoes that change).
 */
export function isTextEntry(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(target.type);
  return target instanceof HTMLElement && target.isContentEditable;
}

export interface ProgramHistory {
  undoSummary: string | null;
  redoSummary: string | null;
  busy: boolean;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  /** Attach to a panel's root: Ctrl/Cmd+Z, Shift+Ctrl/Cmd+Z and Ctrl/Cmd+Y (not while typing). */
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/**
 * Undo and redo for the programming panels (groups, presets, cuelists, cues). History is per
 * user and per show on the server (SPEC §9.5); this only runs the `undo`/`redo` commands and
 * reports what was reverted. The shortcuts live on the panel root, so they work wherever focus
 * is inside the panel, except in a text box, where the browser's own text undo wins.
 */
export function useProgramHistory(): ProgramHistory {
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const run = useProgramRun();
  const history = useHistory();
  const [busy, setBusy] = useState(false);
  const allowed = can('program.edit');
  const bindings = useShortcutBindings(useMe().actor.id);

  const step = useCallback(
    async (kind: 'undo' | 'redo') => {
      setBusy(true);
      try {
        const out = await run(kind === 'undo' ? undoCommand : redoCommand, { steps: 1 });
        const summary = out.entries[0]?.summary;
        toast.push({
          kind: 'info',
          durationMs: BRIEF_TOAST_MS,
          message: summary
            ? t(kind === 'undo' ? 'history.undone' : 'history.redone', { summary })
            : t('history.nothingToDo'),
        });
      } catch (error) {
        toast.push({ kind: 'error', message: errorMessage(t, error) });
      } finally {
        setBusy(false);
      }
    },
    [run, toast, t],
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (isTextEntry(event.target)) return;
      if (!allowed || event.nativeEvent.repeat) return;
      const action = actionForEvent(event.nativeEvent, bindings, 'panel');
      if (!action) return;
      event.preventDefault();
      void step(action === 'redo' ? 'redo' : 'undo');
    },
    [allowed, step, bindings],
  );

  return {
    undoSummary: history.data?.undo[0]?.summary ?? null,
    redoSummary: history.data?.redo[0]?.summary ?? null,
    busy,
    undo: () => step('undo'),
    redo: () => step('redo'),
    onKeyDown,
  };
}

/** The Undo and Redo toolbar buttons of a programming panel. */
export function HistoryButtons({ history }: { history: ProgramHistory }) {
  const { t } = useTranslation();
  return (
    <>
      <Button
        variant="ghost"
        disabled={history.undoSummary === null || history.busy}
        title={
          history.undoSummary
            ? t('history.undoTitle', { summary: history.undoSummary })
            : t('history.nothingToUndo')
        }
        onClick={() => void history.undo()}
      >
        <UndoIcon size={16} />
        {t('history.undo')}
      </Button>
      <Button
        variant="ghost"
        disabled={history.redoSummary === null || history.busy}
        title={
          history.redoSummary
            ? t('history.redoTitle', { summary: history.redoSummary })
            : t('history.nothingToRedo')
        }
        onClick={() => void history.redo()}
      >
        <RedoIcon size={16} />
        {t('history.redo')}
      </Button>
    </>
  );
}
