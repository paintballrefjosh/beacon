import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { formatAddress, selectionAfterArrow, selectionAfterClick } from '../lib/patch-rows.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { Button } from '../ui/button.js';
import { EditIcon, WarningIcon } from '../ui/rig-icons.js';
import { opensContextMenu, useFixtureMenu } from './fixture-menu.js';
import styles from './patch-table.module.css';

export type EditField = 'name' | 'number' | 'address';
const FIELD_ORDER: readonly EditField[] = ['number', 'name', 'address'];

export interface EditFailure {
  message: string;
  details: string[];
  /** The refusal is an overlap the user may force (intentional double-patching). */
  canForce: boolean;
}
export type EditResult = { ok: true } | ({ ok: false } & EditFailure);

export interface PatchTableProps {
  patched: readonly PatchRow[];
  unpatched: readonly PatchRow[];
  selection: readonly string[];
  onSelectionChange: (ids: string[]) => void;
  /** Inline editing needs `patch.edit`. */
  canEdit: boolean;
  /** Apply an edit; resolves to success or a refusal to show next to the cell. */
  onEdit: (row: PatchRow, field: EditField, text: string, force: boolean) => Promise<EditResult>;
  /** Delete key pressed with rows selected. */
  onDeleteKey?: () => void;
  /** Open the edit dialog for a row: the Edit button of each row and double-click on the type. */
  onEditRow?: (row: PatchRow) => void;
}

type Item =
  | { kind: 'header'; section: 'patched' | 'unpatched'; count: number }
  | { kind: 'row'; row: PatchRow };

interface EditState {
  id: string;
  field: EditField;
  text: string;
  busy: boolean;
  failure?: EditFailure;
}

/** Rows beyond this count are windowed: only the visible slice is in the DOM. */
export const VIRTUALIZE_AFTER = 100;
export const ROW_HEIGHT = 36;
const OVERSCAN = 8;
const FALLBACK_VIEWPORT = 720;

function cellText(row: PatchRow, field: EditField): string {
  if (field === 'name') return row.name;
  if (field === 'number') return String(row.number);
  return row.universe !== null && row.address !== null
    ? formatAddress(row.universe, row.address)
    : '';
}

/**
 * The spreadsheet itself: selectable, keyboard-driven rows with inline editing. It owns no data;
 * edits are reported through `onEdit` and the table reflects whatever rows it is given next.
 */
export function PatchTable(props: PatchTableProps) {
  const { patched, unpatched, selection, onSelectionChange, canEdit, onEdit, onDeleteKey } = props;
  const { onEditRow } = props;
  const { t } = useTranslation();
  const scroller = useRef<HTMLDivElement>(null);
  const anchor = useRef<string | null>(null);
  const ownSelection = useRef<readonly string[] | null>(null);
  const [editing, setEditing] = useState<EditState | null>(null);
  /** Set while the editor is being closed on purpose, so the blur it causes does not commit. */
  const closing = useRef(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  // The right-click menu of fixtures (SPEC §10.2).
  const fixtureMenu = useFixtureMenu();

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    if (unpatched.length > 0)
      out.push({ kind: 'header', section: 'patched', count: patched.length });
    for (const row of patched) out.push({ kind: 'row', row });
    if (unpatched.length > 0) {
      out.push({ kind: 'header', section: 'unpatched', count: unpatched.length });
      for (const row of unpatched) out.push({ kind: 'row', row });
    }
    return out;
  }, [patched, unpatched]);

  const rows = useMemo(
    () => items.flatMap((item) => (item.kind === 'row' ? [item.row] : [])),
    [items],
  );
  const orderedIds = useMemo(() => rows.map((r) => r.id), [rows]);
  const rowById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const selected = useMemo(() => new Set(selection), [selection]);
  const rowIndexOf = useMemo(
    () => new Map(items.map((item, i) => [item.kind === 'row' ? item.row.id : '', i])),
    [items],
  );

  const virtual = items.length > VIRTUALIZE_AFTER;

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => setViewport(element.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const viewportHeight = viewport > 0 ? viewport : FALLBACK_VIEWPORT;
  const first = virtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0;
  const last = virtual
    ? Math.min(items.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN)
    : items.length;

  const ensureVisible = useCallback(
    (id: string) => {
      const element = scroller.current;
      const index = rowIndexOf.get(id);
      if (!element || index === undefined) return;
      const top = index * ROW_HEIGHT;
      const height = element.clientHeight || FALLBACK_VIEWPORT;
      if (top < element.scrollTop) element.scrollTop = top;
      else if (top + ROW_HEIGHT > element.scrollTop + height - ROW_HEIGHT) {
        element.scrollTop = top + ROW_HEIGHT - height + ROW_HEIGHT;
      }
    },
    [rowIndexOf],
  );

  // A selection made elsewhere (the 2D plan) scrolls into view here.
  useEffect(() => {
    if (ownSelection.current === selection) return;
    const lastId = selection[selection.length - 1];
    if (lastId !== undefined) ensureVisible(lastId);
  }, [selection, ensureVisible]);

  const select = (ids: string[]) => {
    ownSelection.current = ids;
    onSelectionChange(ids);
  };

  // ---- editing ----------------------------------------------------------------------------

  const startEdit = (id: string, field: EditField) => {
    if (!canEdit) return;
    const row = rowById.get(id);
    if (!row) return;
    ensureVisible(id);
    closing.current = false;
    setEditing({ id, field, text: cellText(row, field), busy: false });
  };

  const nextCell = (id: string, field: EditField, direction: 1 | -1) => {
    const f = FIELD_ORDER.indexOf(field) + direction;
    if (f >= 0 && f < FIELD_ORDER.length) return { id, field: FIELD_ORDER[f] as EditField };
    const at = orderedIds.indexOf(id) + direction;
    const nextId = orderedIds[at];
    if (nextId === undefined) return null;
    return { id: nextId, field: (direction > 0 ? FIELD_ORDER[0] : FIELD_ORDER[2]) as EditField };
  };

  const closeEditor = () => {
    closing.current = true;
    setEditing(null);
    scroller.current?.focus();
  };

  const commit = async (advance: -1 | 0 | 1, force = false) => {
    const state = editing;
    if (!state || state.busy) return;
    const row = rowById.get(state.id);
    const move = () => {
      const target = advance === 0 ? null : nextCell(state.id, state.field, advance);
      if (target) {
        select([target.id]);
        anchor.current = target.id;
        startEdit(target.id, target.field);
      } else {
        closeEditor();
      }
    };
    if (!row || state.text.trim() === cellText(row, state.field)) {
      move();
      return;
    }
    setEditing({ ...state, busy: true });
    const result = await onEdit(row, state.field, state.text, force);
    if (result.ok) {
      move();
    } else {
      const { ok: _ok, ...failure } = result;
      setEditing({ ...state, busy: false, failure });
    }
  };

  const cancelEdit = closeEditor;

  // ---- selection --------------------------------------------------------------------------

  const onRowClick = (event: MouseEvent, row: PatchRow) => {
    const result = selectionAfterClick(
      selection,
      orderedIds,
      row.id,
      { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey },
      anchor.current,
    );
    anchor.current = result.anchor;
    select(result.selection);
  };

  const onGridKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (opensContextMenu(event) && !(event.target instanceof HTMLInputElement)) {
      // From the keyboard the menu opens under the last selected row.
      const last = selection[selection.length - 1];
      const row = [...(scroller.current?.querySelectorAll('[data-id]') ?? [])].find(
        (element) => element.getAttribute('data-id') === last,
      );
      if (fixtureMenu.onKeyDown(event, row ?? scroller.current)) return;
    }
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) {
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
        select(result.selection);
        if (result.focus) ensureVisible(result.focus);
        break;
      }
      case 'Home':
      case 'End': {
        event.preventDefault();
        const id = event.key === 'Home' ? orderedIds[0] : orderedIds[orderedIds.length - 1];
        if (id !== undefined) {
          anchor.current = id;
          select([id]);
          ensureVisible(id);
        }
        break;
      }
      case 'a':
      case 'A':
        if (mod) {
          event.preventDefault();
          select([...orderedIds]);
        }
        break;
      case 'Enter':
      case 'F2': {
        const id = selection[selection.length - 1];
        if (canEdit && id !== undefined) {
          event.preventDefault();
          startEdit(id, 'name');
        }
        break;
      }
      case 'Delete':
      case 'Backspace':
        if (canEdit && selection.length > 0 && onDeleteKey) {
          event.preventDefault();
          onDeleteKey();
        }
        break;
      case 'Escape':
        if (selection.length > 0) select([]);
        break;
      default:
        break;
    }
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void commit(0);
    } else if (event.key === 'Tab') {
      event.preventDefault();
      void commit(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelEdit();
    }
  };

  const isEditingCell = (id: string, field: EditField) =>
    editing?.id === id && editing.field === field ? 'true' : undefined;

  const renderCell = (row: PatchRow, field: EditField, content: string) => {
    const isEditing = editing?.id === row.id && editing.field === field;
    if (!isEditing) return content;
    const state = editing;
    const label = t(`patch.column.${field}`);
    return (
      <>
        <input
          className={styles.cellInput}
          value={state.text}
          autoFocus
          disabled={state.busy}
          aria-label={t('patch.editing', { field: label, name: row.name })}
          aria-invalid={state.failure ? true : undefined}
          inputMode={field === 'name' ? 'text' : 'numeric'}
          maxLength={field === 'name' ? 200 : 12}
          placeholder={field === 'address' ? t('patch.addressPlaceholder') : undefined}
          onChange={(event) =>
            setEditing({ ...state, text: event.target.value, failure: undefined })
          }
          onKeyDown={onInputKeyDown}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onBlur={() => {
            if (!closing.current && !state.failure && !state.busy) void commit(0);
          }}
          onFocus={(event) => event.currentTarget.select()}
        />
        {state.failure ? (
          <div className={styles.cellError} role="alert" onClick={(e) => e.stopPropagation()}>
            <strong>{state.failure.message}</strong>
            {state.failure.details.length > 0 ? (
              <ul>
                {state.failure.details.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            ) : null}
            <div className={styles.cellErrorActions}>
              {state.failure.canForce ? (
                <Button
                  variant="danger"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void commit(0, true)}
                >
                  {t('patch.allowDoublePatch')}
                </Button>
              ) : null}
              <Button onMouseDown={(event) => event.preventDefault()} onClick={cancelEdit}>
                {t('common.cancel')}
              </Button>
            </div>
          </div>
        ) : null}
      </>
    );
  };

  const showEditColumn = canEdit && onEditRow !== undefined;
  // Number, name and address can be typed into; everyone else sees why they cannot.
  const editTip = canEdit ? t('patchEdit.cellTip') : t('patchEdit.readOnlyTip');
  const cellClass = (...names: (string | undefined)[]) =>
    [...names, canEdit ? styles.editable : styles.readOnly].filter(Boolean).join(' ');

  const visible = items.slice(first, last);
  const padTop = first * ROW_HEIGHT;
  const padBottom = Math.max(0, (items.length - last) * ROW_HEIGHT);

  return (
    <>
      <div
        ref={scroller}
        className={styles.scroller}
        data-blank=""
        role="grid"
        aria-label={t('patch.tableLabel')}
        aria-multiselectable="true"
        aria-rowcount={rows.length + 1}
        tabIndex={0}
        onKeyDown={onGridKeyDown}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      >
        <div
          className={styles.grid}
          data-blank=""
          data-actions={showEditColumn ? 'true' : undefined}
        >
          <div className={`${styles.row} ${styles.head}`} role="row" aria-rowindex={1}>
            <div role="columnheader">{t('patch.column.number')}</div>
            <div role="columnheader">{t('patch.column.name')}</div>
            <div role="columnheader">{t('patch.column.type')}</div>
            <div role="columnheader">{t('patch.column.address')}</div>
            <div role="columnheader" className={styles.right}>
              {t('patch.column.footprint')}
            </div>
            <div role="columnheader" className={styles.right}>
              {t('patch.column.end')}
            </div>
            <div role="columnheader">{t('patch.column.tags')}</div>
            {showEditColumn ? (
              <div role="columnheader">
                <span className="sr-only">{t('patchEdit.column')}</span>
              </div>
            ) : null}
          </div>
          <div style={{ height: padTop }} data-blank="" aria-hidden="true" />
          {visible.map((item, offset) => {
            if (item.kind === 'header') {
              return (
                <div
                  key={`h-${item.section}`}
                  className={styles.sectionRow}
                  role="row"
                  aria-rowindex={first + offset + 2}
                >
                  <div role="columnheader" className={styles.sectionCell}>
                    {t(
                      item.section === 'patched'
                        ? 'patch.sectionPatched'
                        : 'patch.sectionUnpatched',
                      { count: item.count },
                    )}
                  </div>
                </div>
              );
            }
            const { row } = item;
            const isSelected = selected.has(row.id);
            const conflict = row.conflictsWith.length > 0 || row.overflow;
            const classes = [
              styles.row,
              isSelected ? styles.selected : '',
              conflict ? styles.conflict : '',
            ]
              .filter(Boolean)
              .join(' ');
            const conflictText = row.overflow
              ? t('patch.overflow', { end: row.endAddress ?? 0 })
              : t('patch.overlapsWith', {
                  list: row.conflictsWith.map((c) => `${c.number} ${c.name}`).join(', '),
                });
            return (
              <div
                key={row.id}
                className={classes}
                role="row"
                aria-rowindex={first + offset + 2}
                aria-selected={isSelected}
                data-id={row.id}
                data-number={row.number}
                data-conflict={conflict ? 'true' : undefined}
                onClick={(event) => onRowClick(event, row)}
                onContextMenu={fixtureMenu.onContextMenu(row.id)}
              >
                <div
                  role="gridcell"
                  className={cellClass(styles.mono)}
                  aria-readonly={canEdit ? undefined : true}
                  title={isEditingCell(row.id, 'number') ? undefined : editTip}
                  data-editing={isEditingCell(row.id, 'number')}
                  onDoubleClick={() => startEdit(row.id, 'number')}
                >
                  {renderCell(row, 'number', String(row.number))}
                </div>
                <div
                  role="gridcell"
                  className={cellClass()}
                  aria-readonly={canEdit ? undefined : true}
                  title={isEditingCell(row.id, 'name') ? undefined : editTip}
                  data-editing={isEditingCell(row.id, 'name')}
                  onDoubleClick={() => startEdit(row.id, 'name')}
                >
                  {renderCell(row, 'name', row.name)}
                </div>
                <div
                  role="gridcell"
                  className={styles.type}
                  title={
                    showEditColumn
                      ? `${row.profileLabel} · ${row.modeName} — ${t('patchEdit.typeTip')}`
                      : `${row.profileLabel} · ${row.modeName}`
                  }
                  onDoubleClick={() => {
                    if (showEditColumn) onEditRow?.(row);
                  }}
                >
                  {row.profileLabel ? (
                    <>
                      <span>{row.profileLabel}</span>
                      <span className={styles.muted}> · {row.modeName}</span>
                    </>
                  ) : (
                    <span className={styles.muted}>{t('patch.unknownProfile')}</span>
                  )}
                </div>
                <div
                  role="gridcell"
                  className={cellClass(styles.mono)}
                  aria-readonly={canEdit ? undefined : true}
                  title={isEditingCell(row.id, 'address') ? undefined : editTip}
                  data-editing={isEditingCell(row.id, 'address')}
                  onDoubleClick={() => startEdit(row.id, 'address')}
                >
                  {renderCell(
                    row,
                    'address',
                    row.universe !== null && row.address !== null
                      ? formatAddress(row.universe, row.address)
                      : '—',
                  )}
                  {conflict ? (
                    <span className={styles.conflictBadge} title={conflictText}>
                      <WarningIcon size={14} />
                      <span className="sr-only">{conflictText}</span>
                    </span>
                  ) : null}
                </div>
                <div role="gridcell" className={`${styles.mono} ${styles.right}`}>
                  {row.footprint > 0 ? row.footprint : '—'}
                </div>
                <div role="gridcell" className={`${styles.mono} ${styles.right}`}>
                  {row.universe !== null && row.endAddress !== null
                    ? formatAddress(row.universe, row.endAddress)
                    : '—'}
                </div>
                <div role="gridcell" className={styles.tags}>
                  {row.tags.map((tag) => (
                    <span key={tag} className={styles.tag}>
                      {tag}
                    </span>
                  ))}
                </div>
                {showEditColumn ? (
                  <div role="gridcell" className={styles.actions}>
                    <button
                      type="button"
                      className={styles.editButton}
                      aria-label={t('patchEdit.rowButton', { name: `${row.number} ${row.name}` })}
                      title={t('patchEdit.rowButtonTip')}
                      data-testid={`patch-edit-${row.number}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        select([row.id]);
                        anchor.current = row.id;
                        onEditRow?.(row);
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      <EditIcon size={16} />
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
          <div style={{ height: padBottom }} data-blank="" aria-hidden="true" />
        </div>
      </div>
      {fixtureMenu.menu}
    </>
  );
}
