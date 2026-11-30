import { useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/button.js';
import styles from './grid.module.css';

export interface CellRef<C extends string> {
  rowId: string;
  col: C;
}

interface EditState<C extends string> extends CellRef<C> {
  text: string;
  busy: boolean;
  error: string | null;
}

export interface CellEditorOptions<C extends string> {
  /** The text to start editing with, or `null` when the cell cannot be edited. */
  textOf(rowId: string, col: C): string | null;
  /** Apply typed text; resolve to an error message to show next to the cell, or `null`. */
  apply(rowId: string, col: C, text: string): Promise<string | null>;
  /** The editable cell after (`1`) or before (`-1`) this one, in Tab order. */
  neighbour(rowId: string, col: C, direction: 1 | -1): CellRef<C> | null;
  /** The editor moved on to another cell (Tab): select its row. */
  onMove?(cell: CellRef<C>): void;
  /** Focus goes back here when editing ends. */
  scroller?: { current: HTMLElement | null };
}

export interface InputOptions {
  label: string;
  inputMode?: 'text' | 'numeric' | 'decimal';
  maxLength?: number;
  placeholder?: string;
}

/**
 * Inline cell editing as in the Patch table: Enter commits, Escape cancels, Tab commits and moves
 * to the next editable cell, blur commits. A refused edit stays open with the reason next to the
 * cell. The hook owns no data; the table renders `input(...)` in the cell being edited.
 */
export function useCellEditor<C extends string>(options: CellEditorOptions<C>) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState<EditState<C> | null>(null);
  /** Set while the editor is closed on purpose, so the blur it causes does not commit. */
  const closing = useRef(false);

  const start = (rowId: string, col: C): void => {
    const text = options.textOf(rowId, col);
    if (text === null) return;
    closing.current = false;
    setEditing({ rowId, col, text, busy: false, error: null });
  };

  const close = (): void => {
    closing.current = true;
    setEditing(null);
    options.scroller?.current?.focus();
  };

  const commit = async (advance: -1 | 0 | 1): Promise<void> => {
    const state = editing;
    if (!state || state.busy) return;
    const move = () => {
      const target = advance === 0 ? null : options.neighbour(state.rowId, state.col, advance);
      if (target) {
        options.onMove?.(target);
        start(target.rowId, target.col);
      } else {
        close();
      }
    };
    if (state.text.trim() === (options.textOf(state.rowId, state.col) ?? '').trim()) {
      move();
      return;
    }
    setEditing({ ...state, busy: true });
    const error = await options.apply(state.rowId, state.col, state.text);
    if (error === null) move();
    else setEditing({ ...state, busy: false, error });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void commit(0);
    } else if (event.key === 'Tab') {
      event.preventDefault();
      void commit(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  const isEditing = (rowId: string, col: C): boolean =>
    editing?.rowId === rowId && editing.col === col;

  /** The input (and refusal) for the cell being edited; `null` for every other cell. */
  const input = (rowId: string, col: C, opts: InputOptions): ReactNode => {
    if (!editing || editing.rowId !== rowId || editing.col !== col) return null;
    const state = editing;
    return (
      <>
        <input
          className={styles.cellInput}
          data-cell-editor="true"
          value={state.text}
          autoFocus
          disabled={state.busy}
          aria-label={opts.label}
          aria-invalid={state.error ? true : undefined}
          inputMode={opts.inputMode ?? 'text'}
          maxLength={opts.maxLength ?? 200}
          placeholder={opts.placeholder}
          onChange={(event) => setEditing({ ...state, text: event.target.value, error: null })}
          onKeyDown={onKeyDown}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onBlur={() => {
            if (!closing.current && !state.error && !state.busy) void commit(0);
          }}
          onFocus={(event) => event.currentTarget.select()}
        />
        {state.error ? (
          <div className={styles.cellError} role="alert" onClick={(e) => e.stopPropagation()}>
            <strong>{state.error}</strong>
            <div className={styles.cellErrorActions}>
              <Button onMouseDown={(event) => event.preventDefault()} onClick={close}>
                {t('common.cancel')}
              </Button>
            </div>
          </div>
        ) : null}
      </>
    );
  };

  return { editing, start, isEditing, cancel: close, input };
}
