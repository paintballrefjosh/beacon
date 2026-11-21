import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  UNIVERSE_SIZE,
  blocksOf,
  clampStart,
  columnsForWidth,
  freeAddressCount,
  hueOf,
  overlapRuns,
  rangeText,
  segmentsOf,
  usedUniverses,
} from '../lib/patch-universe.js';
import type { UniverseBlock } from '../lib/patch-universe.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { WarningIcon } from '../ui/rig-icons.js';
import styles from './patch-universes.module.css';

export interface PatchUniversesProps {
  /** Every fixture, patched or not. */
  rows: readonly PatchRow[];
  /** Selected fixture ids (shared with the Patch table and the other panels). */
  selection: readonly string[];
  onSelectionChange: (ids: string[]) => void;
  /** An Admin may open the edit dialog and drag blocks to a new start address. */
  canEdit: boolean;
  /** Open the edit dialog for a fixture. */
  onEditRow?: (row: PatchRow) => void;
  /**
   * Move a fixture to a new start address in the universe on screen. Resolves to a refusal
   * message to show under the map, or `null` when it was applied.
   */
  onMove?: (row: PatchRow, universe: number, address: number) => Promise<string | null>;
}

interface DragState {
  id: string;
  /** Which address of the fixture was grabbed (0 = its first). */
  offset: number;
  footprint: number;
  from: number;
  x: number;
  y: number;
  moved: boolean;
  target: number;
}

const DRAG_THRESHOLD_PX = 5;

/**
 * The universe map of the Patch panel: all 512 addresses of one universe as a grid, each fixture
 * a colored block over its footprint, free addresses as empty cells and overlaps in red. It is a
 * map of the patch, not live levels (that is the Output Monitor). Clicking a block selects the
 * fixture (the selection is shared), double-click or F2 edits it, and an Admin can drag a block
 * to a new start address.
 */
export function PatchUniverses(props: PatchUniversesProps) {
  const { rows, selection, onSelectionChange, canEdit, onEditRow, onMove } = props;
  const { t } = useTranslation();
  const used = useMemo(() => usedUniverses(rows), [rows]);
  const lastSelected = selection[selection.length - 1];
  const lastRow = useMemo(
    () => (lastSelected === undefined ? undefined : rows.find((r) => r.id === lastSelected)),
    [rows, lastSelected],
  );
  const [universe, setUniverse] = useState<number>(used[0] ?? 1);
  const [jump, setJump] = useState<string>('');
  const [columns, setColumns] = useState<8 | 16 | 32>(32);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressClick = useRef(false);
  const blockRefs = useRef(new Map<string, HTMLElement>());

  // The universe of a fixture selected elsewhere (the 2D plan, the table) comes into view.
  useEffect(() => {
    const target = lastRow?.universe;
    if (target !== undefined && target !== null) setUniverse(target);
  }, [lastRow?.id, lastRow?.universe]);
  useEffect(() => setMoveError(null), [universe]);

  // 32 x 16 addresses when there is room, 16 x 32 or 8 x 64 in a narrow panel.
  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!element) return;
    const measure = () => setColumns(columnsForWidth(element.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const blocks = useMemo(() => blocksOf(rows, universe), [rows, universe]);
  const runs = useMemo(() => overlapRuns(blocks), [blocks]);
  const free = useMemo(() => freeAddressCount(blocks), [blocks]);
  const unpatched = useMemo(() => rows.filter((r) => r.universe === null).length, [rows]);
  const selected = useMemo(() => new Set(selection), [selection]);
  const tabs = used.includes(universe) ? used : [...used, universe].sort((a, b) => a - b);
  const rowCount = UNIVERSE_SIZE / columns;
  const universeConflicts = useMemo(() => {
    const ids = new Set<string>();
    for (const row of rows) {
      if (row.universe !== null && (row.conflictsWith.length > 0 || row.overflow)) {
        ids.add(String(row.universe));
      }
    }
    return ids;
  }, [rows]);

  const nameOf = (block: UniverseBlock) => `${block.row.number} ${block.row.name}`;
  const blockText = (block: UniverseBlock) => {
    const { row } = block;
    const parts = [
      nameOf(block),
      row.profileLabel ? `${row.profileLabel} · ${row.modeName}` : t('patch.unknownProfile'),
      t('patchView.blockRange', {
        range: rangeText(universe, block.start, block.end),
        count: block.end - block.start + 1,
      }),
    ];
    if (block.overflow) parts.push(t('patch.overflow', { end: row.endAddress ?? 0 }));
    else if (row.conflictsWith.length > 0) {
      parts.push(
        t('patch.overlapsWith', {
          list: row.conflictsWith.map((c) => `${c.number} ${c.name}`).join(', '),
        }),
      );
    }
    return parts.join(' · ');
  };

  // ---- selection and editing --------------------------------------------------------------

  const select = (event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, id: string) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      onSelectionChange(
        selected.has(id) ? selection.filter((other) => other !== id) : [...selection, id],
      );
    } else {
      onSelectionChange([id]);
    }
  };

  const onBlockKeyDown = (event: KeyboardEvent<HTMLElement>, block: UniverseBlock) => {
    const index = blocks.indexOf(block);
    const focusAt = (at: number) => {
      const target = blocks[Math.min(blocks.length - 1, Math.max(0, at))];
      if (target) blockRefs.current.get(target.row.id)?.focus();
    };
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        focusAt(index + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        focusAt(index - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusAt(0);
        break;
      case 'End':
        event.preventDefault();
        focusAt(blocks.length - 1);
        break;
      case 'F2':
        if (canEdit && onEditRow) {
          event.preventDefault();
          onEditRow(block.row);
        }
        break;
      case 'Escape':
        if (selection.length > 0) onSelectionChange([]);
        break;
      default:
        break;
    }
  };

  // ---- dragging a block to a new start address --------------------------------------------

  /** The address under a screen point, from the positions of the first cells of the grid. */
  const addressAt = (clientX: number, clientY: number): number | null => {
    const grid = gridRef.current;
    if (!grid) return null;
    const first = grid.querySelector('[data-address="1"]')?.getBoundingClientRect();
    const second = grid.querySelector('[data-address="2"]')?.getBoundingClientRect();
    const below = grid.querySelector(`[data-address="${columns + 1}"]`)?.getBoundingClientRect();
    if (!first || !second || !below) return null;
    const pitchX = second.left - first.left;
    const pitchY = below.top - first.top;
    if (pitchX <= 0 || pitchY <= 0) return null;
    const col = Math.min(columns - 1, Math.max(0, Math.floor((clientX - first.left) / pitchX)));
    const row = Math.min(rowCount - 1, Math.max(0, Math.floor((clientY - first.top) / pitchY)));
    return row * columns + col + 1;
  };

  const canDrag = canEdit && onMove !== undefined;

  const onPointerDown = (event: PointerEvent<HTMLElement>, block: UniverseBlock) => {
    if (!canDrag || event.button !== 0 || busy) return;
    setMoveError(null);
    const grabbed = addressAt(event.clientX, event.clientY) ?? block.start;
    const footprint = block.end - block.start + 1;
    const state: DragState = {
      id: block.row.id,
      offset: Math.min(footprint - 1, Math.max(0, grabbed - block.start)),
      footprint,
      from: block.start,
      x: event.clientX,
      y: event.clientY,
      moved: false,
      target: block.start,
    };
    dragRef.current = state;
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const state = dragRef.current;
    if (!state) return;
    if (!state.moved) {
      if (Math.hypot(event.clientX - state.x, event.clientY - state.y) < DRAG_THRESHOLD_PX) return;
      state.moved = true;
    }
    const address = addressAt(event.clientX, event.clientY);
    if (address !== null) state.target = clampStart(address - state.offset, state.footprint);
    setDrag({ ...state });
  };

  const endDrag = (event: PointerEvent<HTMLElement>, block: UniverseBlock, commit: boolean) => {
    const state = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    if (!state?.moved) return;
    suppressClick.current = true;
    if (!commit || !onMove || state.target === state.from) return;
    setBusy(true);
    setMoveError(null);
    void onMove(block.row, universe, state.target)
      .then((message) => setMoveError(message))
      .finally(() => setBusy(false));
  };

  // ---- rendering --------------------------------------------------------------------------

  const gridStyle = { '--cols': columns } as CSSProperties;
  const cells = [];
  for (let a = 1; a <= UNIVERSE_SIZE; a++) {
    const index = a - 1;
    cells.push(
      <div
        key={a}
        className={styles.free}
        data-address={a}
        aria-hidden="true"
        style={{ gridRow: Math.floor(index / columns) + 1, gridColumn: (index % columns) + 2 }}
      />,
    );
  }
  const rowLabels = [];
  for (let r = 0; r < rowCount; r++) {
    rowLabels.push(
      <div key={r} className={styles.rowLabel} aria-hidden="true" style={{ gridRow: r + 1 }}>
        {String(r * columns + 1).padStart(3, '0')}
      </div>,
    );
  }

  const segmentNodes = blocks.flatMap((block) => {
    const { row } = block;
    const isSelected = selected.has(row.id);
    const dragging = drag?.moved === true && drag.id === row.id;
    const text = blockText(block);
    const hue = hueOf(row.profileId || row.profileLabel || row.id);
    return segmentsOf(block.start, block.end, columns).map((segment, i) => {
      const style = {
        gridRow: segment.row + 1,
        gridColumn: `${segment.col + 2} / span ${segment.span}`,
        '--hue': hue,
      } as CSSProperties;
      const classes = [
        styles.block,
        segment.first ? styles.first : '',
        isSelected ? styles.selected : '',
        block.conflict ? styles.conflict : '',
        dragging ? styles.dragging : '',
        canDrag ? styles.draggable : '',
      ]
        .filter(Boolean)
        .join(' ');
      const shared = {
        className: classes,
        style,
        'data-fixture': row.id,
        'data-number': row.number,
        'data-conflict': block.conflict ? 'true' : undefined,
        onClick: (event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            return;
          }
          select(event, row.id);
        },
        onDoubleClick: () => {
          if (canEdit) onEditRow?.(row);
        },
        onPointerDown: (event: PointerEvent<HTMLElement>) => onPointerDown(event, block),
        onPointerMove,
        onPointerUp: (event: PointerEvent<HTMLElement>) => endDrag(event, block, true),
        onPointerCancel: (event: PointerEvent<HTMLElement>) => endDrag(event, block, false),
      };
      if (!segment.first) {
        // The rest of a fixture that wraps onto the next rows: mouse only, one tab stop per fixture.
        return <div key={`${row.id}-${i}`} {...shared} aria-hidden="true" title={text} />;
      }
      return (
        <button
          key={`${row.id}-${i}`}
          type="button"
          {...shared}
          ref={(element) => {
            if (element) blockRefs.current.set(row.id, element);
            else blockRefs.current.delete(row.id);
          }}
          aria-pressed={isSelected}
          aria-label={text}
          title={text}
          onKeyDown={(event) => onBlockKeyDown(event, block)}
        >
          <span className={styles.number}>{row.number}</span>
          <span className={styles.name}>{row.name}</span>
          {block.conflict ? (
            <span className={styles.warn} aria-hidden="true">
              <WarningIcon size={12} />
            </span>
          ) : null}
        </button>
      );
    });
  });

  const overlapNodes = runs.flatMap(([from, to]) =>
    segmentsOf(from, to, columns).map((segment, i) => (
      <div
        key={`overlap-${from}-${i}`}
        className={styles.overlap}
        aria-hidden="true"
        data-overlap={`${from}-${to}`}
        style={{
          gridRow: segment.row + 1,
          gridColumn: `${segment.col + 2} / span ${segment.span}`,
        }}
      />
    )),
  );

  const ghostNodes =
    drag?.moved === true
      ? segmentsOf(drag.target, drag.target + drag.footprint - 1, columns).map((segment, i) => (
          <div
            key={`ghost-${i}`}
            className={styles.ghost}
            aria-hidden="true"
            data-testid="patch-drop-target"
            style={{
              gridRow: segment.row + 1,
              gridColumn: `${segment.col + 2} / span ${segment.span}`,
            }}
          />
        ))
      : null;

  const onTabKeyDown = (event: KeyboardEvent<HTMLElement>, index: number) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = tabs[(index + step + tabs.length) % tabs.length];
    if (next !== undefined) setUniverse(next);
    const list = event.currentTarget.parentElement;
    window.setTimeout(
      () => list?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus(),
      0,
    );
  };

  const goTo = () => {
    const n = Math.trunc(Number(jump));
    if (Number.isFinite(n) && n >= 1 && n <= 63999) {
      setUniverse(n);
      setJump('');
    }
  };

  return (
    <div ref={rootRef} className={styles.root} data-testid="patch-universes">
      <div className={styles.bar}>
        <div role="tablist" aria-label={t('patchView.universes')} className={styles.tabs}>
          {tabs.map((n, index) => (
            <button
              key={n}
              type="button"
              role="tab"
              id={`patch-universe-tab-${n}`}
              aria-selected={n === universe}
              aria-controls="patch-universe-map"
              tabIndex={n === universe ? 0 : -1}
              className={`${styles.tab} ${n === universe ? styles.tabActive : ''}`}
              data-universe={n}
              onClick={() => setUniverse(n)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
            >
              {t('patchView.universeTab', { n })}
              {universeConflicts.has(String(n)) ? (
                <span className={styles.tabWarn} title={t('patchView.tabConflict')}>
                  <WarningIcon size={12} />
                  <span className="sr-only">{t('patchView.tabConflict')}</span>
                </span>
              ) : null}
            </button>
          ))}
        </div>
        <div className={styles.jump}>
          <label>
            <span className={styles.jumpLabel}>{t('patchView.goTo')}</span>
            <input
              type="number"
              min={1}
              max={63999}
              inputMode="numeric"
              value={jump}
              placeholder={String(universe)}
              onChange={(event) => setJump(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  goTo();
                }
              }}
              className={styles.jumpInput}
            />
          </label>
        </div>
      </div>

      <p className={styles.summary} aria-live="polite" data-testid="patch-universe-summary">
        {t('patchView.summary', { universe, used: UNIVERSE_SIZE - free, free })}
        {runs.length > 0 ? (
          <strong className={styles.summaryWarn}>
            {' · '}
            {t('patchView.overlaps', { count: runs.length })}
          </strong>
        ) : null}
      </p>

      <ul className={styles.legend} aria-label={t('patchView.legend')}>
        <li>
          <span className={`${styles.swatch} ${styles.swatchFree}`} aria-hidden="true" />
          {t('patchView.legendFree')}
        </li>
        <li>
          <span className={`${styles.swatch} ${styles.swatchFixture}`} aria-hidden="true" />
          {t('patchView.legendFixture')}
        </li>
        <li>
          <span className={`${styles.swatch} ${styles.swatchOverlap}`} aria-hidden="true" />
          {t('patchView.legendOverlap')}
        </li>
      </ul>

      <div className={styles.scroll}>
        <div
          ref={gridRef}
          id="patch-universe-map"
          role="tabpanel"
          aria-label={t('patchView.mapLabel', { n: universe })}
          className={styles.grid}
          style={gridStyle}
        >
          {rowLabels}
          {cells}
          {segmentNodes}
          {overlapNodes}
          {ghostNodes}
        </div>
      </div>

      {blocks.length === 0 ? (
        <p className={styles.note} role="status">
          {t('patchView.emptyUniverse', { n: universe })}
        </p>
      ) : null}
      {runs.length > 0 ? (
        <ul className={styles.conflictList} aria-label={t('patchView.overlapListLabel')}>
          {runs.map(([from, to]) => {
            const names = blocks
              .filter((b) => b.start <= to && b.end >= from)
              .map(nameOf)
              .join(', ');
            return (
              <li key={from}>
                <WarningIcon size={14} />
                <span>
                  {t('patchView.overlapRun', { range: rangeText(universe, from, to), names })}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {moveError ? (
        <p className={styles.moveError} role="alert">
          {moveError}
        </p>
      ) : null}
      {unpatched > 0 ? (
        <p className={styles.note}>{t('patchView.unpatchedNote', { count: unpatched })}</p>
      ) : null}
      <p className={styles.note}>{canDrag ? t('patchView.hintEdit') : t('patchView.hintView')}</p>
    </div>
  );
}
