import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, KeyboardEvent, MouseEvent, PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  GRID_COLUMNS,
  MIN_CELL,
  addressAtPoint,
  buildCells,
  checkFootprint,
  labelAnchors,
  neighbourFixture,
  tabUniverses,
} from '../lib/patch-grid.js';
import type { CellModel, FootprintFit } from '../lib/patch-grid.js';
import { hasPatchDrag, patchDragStore, readPatchDrag, writePatchDrag } from '../lib/patch-dnd.js';
import type { PatchDragInfo, PatchDragPayload } from '../lib/patch-dnd.js';
import { selectionAfterClick } from '../lib/patch-rows.js';
import type { PatchRow } from '../lib/patch-rows.js';
import {
  UNIVERSE_SIZE,
  blocksOf,
  clampStart,
  freeAddressCount,
  hueOf,
  overlapRuns,
  rangeText,
  segmentsOf,
  usedUniverses,
} from '../lib/patch-universe.js';
import type { UniverseBlock } from '../lib/patch-universe.js';
import { openAddFixtures } from '../state/add-fixtures-popup.js';
import { patchAddStore, usePatchAddPreview } from '../state/patch-add.js';
import { Button } from '../ui/button.js';
import { WarningIcon } from '../ui/rig-icons.js';
import { opensContextMenu, useFixtureMenu } from './fixture-menu.js';
import styles from './patch-grid.module.css';

export interface PatchGridProps {
  /** Every fixture, patched or not. */
  rows: readonly PatchRow[];
  /** Selected fixture ids (shared with the Patch table and the other panels). */
  selection: readonly string[];
  onSelectionChange: (ids: string[]) => void;
  /** An Admin may edit, delete and drag fixtures. */
  canEdit: boolean;
  /** Open the edit dialog for a fixture (double-click, Enter). */
  onEditRow?: (row: PatchRow) => void;
  /** The selection bar's Re-address… */
  onReaddress?: () => void;
  /** Delete the selection (the Delete key and the bar's button); the caller confirms. */
  onDeleteSelected?: () => void;
  /**
   * Move a fixture to a new start address in the universe on screen. Resolves to a refusal
   * message to show under the grid, or `null` when it was applied.
   */
  onMove?: (row: PatchRow, universe: number, address: number) => Promise<string | null>;
  /** Something from the Library (or an unpatched fixture) was dropped on an address. */
  onDropPayload?: (
    payload: PatchDragPayload,
    universe: number,
    address: number,
  ) => Promise<string | null>;
}

interface DragState {
  id: string;
  pointerId: number;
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

interface ExtraAnchor {
  id: string;
  label: string;
  selected: boolean;
}

const NO_ANCHORS: readonly ExtraAnchor[] = [];

interface CellProps {
  address: number;
  /** Fixture color (hue); null for a free address. */
  hue: number | null;
  fixtureId: string | undefined;
  conflict: boolean;
  hover: boolean;
  selected: boolean;
  dragging: boolean;
  ghost: boolean;
  /** The ghost is a footprint that does not fit (overlap, or past address 512). */
  ghostBad: boolean;
  preview: boolean;
  /** A pending address that is not free (taken by a fixture, or past 512). */
  previewBad: boolean;
  /** The name of a fixture that is about to be added, drawn in its first pending cell. */
  pendingLabel: string | undefined;
  pendingSpan: number;
  /** Where a fixture's first cell is: its keyboard stop. */
  anchor: boolean;
  tabStop: boolean;
  /** More fixtures that start in this same cell (stacked on one address). */
  extraAnchors: readonly ExtraAnchor[];
  /** The label to draw in this cell, when it starts one. */
  label: string | undefined;
  span: number;
  title: string | undefined;
  ariaLabel: string | undefined;
  draggable: boolean;
}

/** One address of the grid. Memoised: a hover or drag only re-renders the cells that change. */
const Cell = memo(function Cell(props: CellProps) {
  const { address, hue, fixtureId, label } = props;
  const classes = [
    styles.cell,
    hue === null ? styles.free : styles.patched,
    props.conflict ? styles.conflict : '',
    props.hover ? styles.hover : '',
    props.selected ? styles.selected : '',
    props.dragging ? styles.dragging : '',
    props.ghost ? (props.ghostBad ? styles.ghostBad : styles.ghost) : '',
    props.preview ? (props.previewBad ? styles.previewBad : styles.preview) : '',
    props.draggable ? styles.draggable : '',
  ]
    .filter(Boolean)
    .join(' ');
  const style = (hue === null ? undefined : { '--hue': hue }) as CSSProperties | undefined;
  const common = {
    className: classes,
    style,
    'data-address': address,
    'data-fixture': fixtureId,
    'data-conflict': props.conflict ? 'true' : undefined,
    'data-hover': props.hover ? 'true' : undefined,
    'data-selected': props.selected ? 'true' : undefined,
    'data-ghost': props.ghost ? 'true' : undefined,
    'data-fit': props.ghost ? (props.ghostBad ? 'bad' : 'ok') : undefined,
    'data-preview': props.preview ? 'true' : undefined,
    'data-preview-bad': props.preview && props.previewBad ? 'true' : undefined,
    title: props.title,
  };
  const content = (
    <>
      <span className={styles.addr} aria-hidden="true">
        {address}
      </span>
      {label !== undefined ? (
        <span className={styles.label} style={{ '--span': props.span } as CSSProperties}>
          {label}
        </span>
      ) : null}
      {props.pendingLabel !== undefined ? (
        <span
          className={`${styles.label} ${styles.pendingLabel}`}
          style={{ '--span': props.pendingSpan } as CSSProperties}
          data-pending-label=""
        >
          {props.pendingLabel}
        </span>
      ) : null}
    </>
  );
  if (props.anchor) {
    return (
      <div
        {...common}
        role="button"
        tabIndex={props.tabStop ? 0 : -1}
        aria-pressed={props.selected}
        aria-label={props.ariaLabel}
        data-anchor={fixtureId}
      >
        {content}
        {props.extraAnchors.map((extra) => (
          <span
            key={extra.id}
            role="button"
            tabIndex={-1}
            className="sr-only"
            aria-pressed={extra.selected}
            aria-label={extra.label}
            data-anchor={extra.id}
          />
        ))}
      </div>
    );
  }
  return (
    <div {...common} aria-hidden="true">
      {content}
    </div>
  );
});

/**
 * The patch as a graphical table: one tab per universe, each a 32 x 16 grid of its 512
 * addresses. Patched addresses are filled with the fixture type's color, a fixture's name runs
 * across its own cells, hovering any cell outlines the whole fixture, and overlaps are red.
 * Clicking selects (the selection is shared with the other panels), double-click or Enter edits,
 * and an Admin can drag a fixture to a new start address or drop a library type onto a cell.
 */
export function PatchGrid(props: PatchGridProps) {
  const {
    rows,
    selection,
    onSelectionChange,
    canEdit,
    onEditRow,
    onReaddress,
    onDeleteSelected,
    onMove,
    onDropPayload,
  } = props;
  const { t } = useTranslation();
  const used = useMemo(() => usedUniverses(rows), [rows]);
  const lastSelected = selection[selection.length - 1];
  const lastRow = useMemo(
    () => (lastSelected === undefined ? undefined : rows.find((r) => r.id === lastSelected)),
    [rows, lastSelected],
  );
  const previewRanges = usePatchAddPreview();
  const [universe, setUniverse] = useState<number>(used[0] ?? 1);
  const [extra, setExtra] = useState<number[]>([]);
  const [adding, setAdding] = useState(false);
  const [jump, setJump] = useState('');
  const [hover, setHover] = useState<string | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  /** Something from the Library or the unpatched list is over this address of the grid. */
  const [dropOver, setDropOver] = useState<{ address: number; info: PatchDragInfo | null } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [unpatchedOpen, setUnpatchedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  // The right-click menu of fixtures (SPEC §10.2).
  const fixtureMenu = useFixtureMenu();
  const dragRef = useRef<DragState | null>(null);
  const suppressClick = useRef(false);
  const anchorRef = useRef<string | null>(null);

  // The universe of a fixture selected elsewhere (the 2D plan, the table) comes into view.
  useEffect(() => {
    const target = lastRow?.universe;
    if (target !== undefined && target !== null) setUniverse(target);
  }, [lastRow?.id, lastRow?.universe]);
  useEffect(() => setNotice(null), [universe]);

  const blocks = useMemo(() => blocksOf(rows, universe), [rows, universe]);
  const cells = useMemo(() => buildCells(blocks), [blocks]);
  const runs = useMemo(() => overlapRuns(blocks), [blocks]);
  const free = useMemo(() => freeAddressCount(blocks), [blocks]);
  const unpatchedRows = useMemo(() => rows.filter((r) => r.universe === null), [rows]);
  const selected = useMemo(() => new Set(selection), [selection]);
  const blockById = useMemo(() => new Map(blocks.map((b) => [b.row.id, b])), [blocks]);

  const previewUniverses = useMemo(
    () => [...new Set(previewRanges.map((r) => r.universe))],
    [previewRanges],
  );
  const tabs = tabUniverses(used, [...extra, ...previewUniverses], universe);
  const perUniverse = useMemo(() => {
    const counts = new Map<number, { fixtures: number; conflict: boolean }>();
    for (const row of rows) {
      if (row.universe === null) continue;
      const entry = counts.get(row.universe) ?? { fixtures: 0, conflict: false };
      entry.fixtures += 1;
      if (row.conflictsWith.length > 0 || row.overflow) entry.conflict = true;
      counts.set(row.universe, entry);
    }
    return counts;
  }, [rows]);

  const previewSet = useMemo(() => {
    const set = new Set<number>();
    for (const range of previewRanges) {
      if (range.universe !== universe) continue;
      for (let a = range.start; a <= range.end && a <= UNIVERSE_SIZE; a++) set.add(a);
    }
    return set;
  }, [previewRanges, universe]);
  /** Addresses of a pending run that cannot be used at all (it runs past 512). */
  const previewBadSet = useMemo(() => {
    const set = new Set<number>();
    for (const range of previewRanges) {
      if (range.universe !== universe || !range.bad) continue;
      for (let a = range.start; a <= range.end && a <= UNIVERSE_SIZE; a++) set.add(a);
    }
    return set;
  }, [previewRanges, universe]);

  /** The names of the fixtures the Add Fixtures panel is about to add, by first address. */
  const pendingAt = useMemo(() => {
    const map = new Map<number, { text: string; span: number }>();
    for (const range of previewRanges) {
      if (range.universe !== universe || range.label === undefined) continue;
      const first = segmentsOf(range.start, Math.min(range.end, UNIVERSE_SIZE), GRID_COLUMNS)[0];
      if (!first) continue;
      map.set(first.row * GRID_COLUMNS + first.col + 1, { text: range.label, span: first.span });
    }
    return map;
  }, [previewRanges, universe]);

  const canDrag = canEdit && onMove !== undefined;
  const dragging = drag?.moved === true ? drag : null;
  /**
   * The footprint outlined while something is being dragged: a patched fixture being moved, or a
   * Library type or unpatched fixture held over an address. `null`: nothing is being dragged
   * (or the drag does not say how big it is, which keeps the single-cell outline).
   */
  const placement = useMemo<{
    fit: FootprintFit;
    label: string;
    modeName: string | null;
  } | null>(() => {
    if (dragging) {
      const row = rows.find((r) => r.id === dragging.id);
      return {
        fit: checkFootprint(blocks, dragging.target, dragging.footprint, dragging.id),
        label: row ? `${row.number} ${row.name}` : '',
        modeName: null,
      };
    }
    if (dropOver?.info) {
      const { info } = dropOver;
      return {
        fit: checkFootprint(blocks, dropOver.address, info.footprint, info.fixtureId),
        label: info.label,
        modeName: info.modeName,
      };
    }
    return null;
  }, [blocks, dragging, dropOver, rows]);
  const ghost = useMemo(() => {
    const set = new Set<number>();
    if (placement) {
      for (let a = placement.fit.start; a <= placement.fit.end; a++) set.add(a);
    } else if (dropOver !== null) set.add(dropOver.address);
    return set;
  }, [placement, dropOver]);
  const ghostBad = placement !== null && !placement.fit.ok;

  const tabStopId =
    focusId !== null && blockById.has(focusId) ? focusId : (blocks[0]?.row.id ?? null);

  const textFor = (block: UniverseBlock) => {
    const { row } = block;
    const parts = [
      `${row.number} ${row.name}`,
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

  // ---- the cells --------------------------------------------------------------------------

  const labelAt = useMemo(() => {
    const map = new Map<number, { text: string; span: number }>();
    for (const block of blocks) {
      for (const anchor of labelAnchors(block)) {
        if (!map.has(anchor.address))
          map.set(anchor.address, { text: block.row.name, span: anchor.span });
      }
    }
    return map;
  }, [blocks]);

  const cellNodes = useMemo(() => {
    const nodes = [];
    for (let address = 1; address <= UNIVERSE_SIZE; address++) {
      const model: CellModel | undefined = cells[address - 1];
      const block = model?.block;
      const id = block?.row.id;
      const isAnchor = model !== undefined && model.starts.length > 0;
      const label = labelAt.get(address);
      const isHover = hover !== null && model !== undefined && model.owners.includes(hover);
      const isSelected = model !== undefined && model.owners.some((o) => selected.has(o));
      const text = block ? textFor(block) : undefined;
      nodes.push(
        <Cell
          key={address}
          address={address}
          hue={block ? hueOf(block.row.profileId || block.row.profileLabel || block.row.id) : null}
          fixtureId={id}
          conflict={model?.conflict ?? false}
          hover={isHover}
          selected={isSelected}
          dragging={dragging !== null && model !== undefined && model.owners.includes(dragging.id)}
          ghost={ghost.has(address)}
          ghostBad={ghostBad}
          preview={previewSet.has(address) || previewBadSet.has(address)}
          previewBad={previewBadSet.has(address) || (previewSet.has(address) && id !== undefined)}
          pendingLabel={pendingAt.get(address)?.text}
          pendingSpan={pendingAt.get(address)?.span ?? 1}
          anchor={isAnchor}
          tabStop={isAnchor && id === tabStopId}
          extraAnchors={
            model && model.starts.length > 1
              ? model.starts.slice(1).map((other) => ({
                  id: other.row.id,
                  label: textFor(other),
                  selected: selected.has(other.row.id),
                }))
              : NO_ANCHORS
          }
          label={label?.text}
          span={label?.span ?? 1}
          title={text}
          ariaLabel={isAnchor ? text : undefined}
          draggable={canDrag && block !== undefined}
        />,
      );
    }
    return nodes;
    // `textFor` only depends on `t` and `universe`.
  }, [
    cells,
    labelAt,
    hover,
    selected,
    dragging,
    ghost,
    ghostBad,
    previewSet,
    previewBadSet,
    pendingAt,
    tabStopId,
    canDrag,
    universe,
    t,
  ]);

  // ---- selection and keyboard -------------------------------------------------------------

  const orderedIds = useMemo(() => blocks.map((b) => b.row.id), [blocks]);

  const select = (event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, id: string) => {
    const result = selectionAfterClick(
      selection,
      orderedIds,
      id,
      { shift: event.shiftKey, toggle: event.ctrlKey || event.metaKey },
      anchorRef.current,
    );
    anchorRef.current = result.anchor;
    onSelectionChange(result.selection);
    setFocusId(id);
  };

  const rowOf = (id: string) => rows.find((r) => r.id === id);

  const focusFixture = (id: string) => {
    setFocusId(id);
    gridRef.current?.querySelector<HTMLElement>(`[data-anchor="${id}"]`)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    const id = target.getAttribute?.('data-anchor') ?? null;
    if (id === null) return;
    // The context-menu key (or Shift+F10) opens the fixture menu for the focused fixture.
    if (opensContextMenu(event) && fixtureMenu.onKeyDown(event, target, id)) return;
    const row = rowOf(id);
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown': {
        event.preventDefault();
        const next = neighbourFixture(blocks, id, event.key);
        if (next === null) break;
        if (event.shiftKey) {
          onSelectionChange(selection.includes(next) ? [...selection] : [...selection, next]);
        } else {
          onSelectionChange([next]);
          anchorRef.current = next;
        }
        focusFixture(next);
        break;
      }
      case 'Home':
      case 'End': {
        event.preventDefault();
        const edge = event.key === 'Home' ? blocks[0] : blocks[blocks.length - 1];
        if (edge) {
          onSelectionChange([edge.row.id]);
          focusFixture(edge.row.id);
        }
        break;
      }
      case ' ': {
        event.preventDefault();
        select({ ctrlKey: true, metaKey: false, shiftKey: false }, id);
        break;
      }
      case 'Enter':
      case 'F2':
        if (canEdit && row && onEditRow) {
          event.preventDefault();
          onEditRow(row);
        }
        break;
      case 'Delete':
      case 'Backspace':
        if (canEdit && onDeleteSelected) {
          event.preventDefault();
          if (!selected.has(id)) onSelectionChange([id]);
          onDeleteSelected();
        }
        break;
      case 'Escape':
        if (selection.length > 0) onSelectionChange([]);
        break;
      default:
        break;
    }
  };

  const cellOf = (target: EventTarget | null): HTMLElement | null =>
    target instanceof Element ? target.closest<HTMLElement>('[data-address]') : null;

  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    const id = cellOf(event.target)?.getAttribute('data-fixture');
    if (id) fixtureMenu.onContextMenu(id)(event);
  };

  const onClick = (event: MouseEvent<HTMLElement>) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    const cell = cellOf(event.target);
    if (!cell) return;
    const id = cell.getAttribute('data-fixture');
    if (id) {
      select(event, id);
      return;
    }
    const address = Number(cell.getAttribute('data-address'));
    // An empty cell: clear the selection, and prefill "Add fixtures" when that panel is open.
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && selection.length > 0) {
      onSelectionChange([]);
    }
    if (canEdit && patchAddStore.isOpen()) patchAddStore.prefillAddress(universe, address);
  };

  const onDoubleClick = (event: MouseEvent<HTMLElement>) => {
    if (!canEdit) return;
    const cell = cellOf(event.target);
    const id = cell?.getAttribute('data-fixture');
    if (!id) {
      // A free address: add fixtures starting here (the popup opens with it filled in).
      const address = Number(cell?.getAttribute('data-address'));
      if (Number.isInteger(address) && address >= 1) openAddFixtures({ universe, address });
      return;
    }
    const row = rowOf(id);
    if (row && onEditRow) onEditRow(row);
  };

  const onPointerOver = (event: PointerEvent<HTMLElement>) => {
    const id = cellOf(event.target)?.getAttribute('data-fixture') ?? null;
    setHover((current) => (current === id ? current : id));
  };

  // ---- dragging a fixture to a new start address ------------------------------------------

  const addressUnder = (clientX: number, clientY: number): number | null => {
    const grid = gridRef.current;
    return grid ? addressAtPoint(clientX, clientY, grid.getBoundingClientRect()) : null;
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!canDrag || event.button !== 0 || busy) return;
    const cell = cellOf(event.target);
    const id = cell?.getAttribute('data-fixture');
    const block = id ? blockById.get(id) : undefined;
    if (!block) return;
    setNotice(null);
    const grabbed = addressUnder(event.clientX, event.clientY) ?? block.start;
    const footprint = block.end - block.start + 1;
    dragRef.current = {
      id: block.row.id,
      pointerId: event.pointerId,
      offset: Math.min(footprint - 1, Math.max(0, grabbed - block.start)),
      footprint,
      from: block.start,
      x: event.clientX,
      y: event.clientY,
      moved: false,
      target: block.start,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const state = dragRef.current;
    if (!state) return;
    if (!state.moved) {
      if (Math.hypot(event.clientX - state.x, event.clientY - state.y) < DRAG_THRESHOLD_PX) return;
      state.moved = true;
      gridRef.current?.setPointerCapture?.(state.pointerId);
    }
    const address = addressUnder(event.clientX, event.clientY);
    if (address !== null) state.target = clampStart(address - state.offset, state.footprint);
    setDrag({ ...state });
  };

  const endDrag = (commit: boolean) => {
    const state = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (!state) return;
    if (gridRef.current?.hasPointerCapture?.(state.pointerId)) {
      gridRef.current.releasePointerCapture?.(state.pointerId);
    }
    if (!state.moved) return;
    suppressClick.current = true;
    // The click that follows a drag is swallowed; make sure a missing one does not stick.
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);
    const row = rowOf(state.id);
    if (!commit || !onMove || !row || state.target === state.from) return;
    setBusy(true);
    setNotice(null);
    void onMove(row, universe, state.target)
      .then((message) => setNotice(message))
      .finally(() => setBusy(false));
  };

  // ---- dropping a library type or an unpatched fixture on an address ----------------------

  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (!canEdit || !onDropPayload || !hasPatchDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    const address = Number(cellOf(event.target)?.getAttribute('data-address'));
    if (!Number.isFinite(address) || address < 1) {
      setDropOver(null);
      return;
    }
    // The dragged data cannot be read until the drop; what it is comes from the drag store.
    const info = patchDragStore.get();
    setDropOver((current) =>
      current && current.address === address && current.info === info ? current : { address, info },
    );
  };

  const onDragLeave = (event: DragEvent<HTMLElement>) => {
    // Moving from one cell to the next also leaves the first: only leaving the grid counts.
    const to = event.relatedTarget;
    if (to instanceof Node && event.currentTarget.contains(to)) return;
    setDropOver(null);
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    setDropOver(null);
    if (!canEdit || !onDropPayload) return;
    const payload = readPatchDrag(event.dataTransfer);
    const address = Number(cellOf(event.target)?.getAttribute('data-address'));
    if (!payload || !Number.isFinite(address) || address < 1) return;
    event.preventDefault();
    setNotice(null);
    // It would not fit: say why here instead of asking the server to refuse it.
    const info = patchDragStore.get();
    if (info) {
      const fit = checkFootprint(blocks, address, info.footprint, info.fixtureId);
      if (!fit.ok) {
        setNotice(`${dropWhat(info.label, info.modeName)}: ${reasonText(fit)}`);
        return;
      }
    }
    setBusy(true);
    void onDropPayload(payload, universe, address)
      .then((message) => setNotice(message))
      .finally(() => setBusy(false));
  };

  /** "Acme LED Par, Extended mode" (or just the name when the mode is already fixed). */
  const dropWhat = (label: string, modeName: string | null): string =>
    modeName ? t('patchGrid.drop.what', { label, mode: modeName }) : label;

  /** "overlaps Mover 2" / "needs 16 channels, only 9 left", all reasons joined. */
  const reasonText = (fit: FootprintFit): string =>
    fit.reasons
      .map((reason) => {
        if (reason.kind === 'overflow') {
          return t('patchGrid.drop.overflow', { count: reason.needed, left: reason.left });
        }
        const shown = reason.names.slice(0, 3).join(', ');
        const rest = reason.names.length - 3;
        return t('patchGrid.drop.overlaps', {
          names: rest > 0 ? t('patchGrid.drop.more', { names: shown, count: rest }) : shown,
        });
      })
      .join('; ');

  /** The status line while a footprint is outlined: what, where, and whether it fits. */
  const dropStatus = placement
    ? {
        ok: placement.fit.ok,
        text: t(placement.fit.ok ? 'patchGrid.drop.fits' : 'patchGrid.drop.noFit', {
          what: dropWhat(placement.label, placement.modeName),
          range: rangeText(universe, placement.fit.start, placement.fit.end),
          count: placement.fit.footprint,
          reasons: reasonText(placement.fit),
        }),
      }
    : null;

  // ---- tabs -------------------------------------------------------------------------------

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

  const showUniverse = () => {
    const n = Math.trunc(Number(jump));
    if (Number.isFinite(n) && n >= 1 && n <= 63999) {
      setExtra((list) => (list.includes(n) ? list : [...list, n]));
      setUniverse(n);
      setJump('');
      setAdding(false);
    }
  };

  const nameOf = (block: UniverseBlock) => `${block.row.number} ${block.row.name}`;
  const gridStyle = { '--min-cell': `${MIN_CELL}px` } as CSSProperties;

  return (
    <div className={styles.root} data-testid="patch-grid">
      <div className={styles.bar}>
        <div role="tablist" aria-label={t('patchGrid.tabsLabel')} className={styles.tabs}>
          {tabs.map((n, index) => {
            const info = perUniverse.get(n);
            return (
              <button
                key={n}
                type="button"
                role="tab"
                id={`patch-grid-tab-${n}`}
                aria-selected={n === universe}
                aria-controls="patch-grid-panel"
                tabIndex={n === universe ? 0 : -1}
                className={`${styles.tab} ${n === universe ? styles.tabActive : ''}`}
                data-universe={n}
                onClick={() => setUniverse(n)}
                onKeyDown={(event) => onTabKeyDown(event, index)}
              >
                {t('patchView.universeTab', { n })}
                <span
                  className={styles.count}
                  aria-label={t('patchGrid.tabCount', { count: info?.fixtures ?? 0 })}
                >
                  {info?.fixtures ?? 0}
                </span>
                {info?.conflict ? (
                  <span className={styles.tabWarn} title={t('patchView.tabConflict')}>
                    <WarningIcon size={12} />
                    <span className="sr-only">{t('patchView.tabConflict')}</span>
                  </span>
                ) : null}
              </button>
            );
          })}
          {adding ? (
            <form
              className={styles.addForm}
              onSubmit={(event) => {
                event.preventDefault();
                showUniverse();
              }}
            >
              <input
                type="number"
                min={1}
                max={63999}
                inputMode="numeric"
                autoFocus
                aria-label={t('patchGrid.addUniverseLabel')}
                className={styles.jumpInput}
                value={jump}
                onChange={(event) => setJump(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setAdding(false);
                    setJump('');
                  }
                }}
              />
              <Button type="submit">{t('patchGrid.addUniverseGo')}</Button>
            </form>
          ) : (
            <button
              type="button"
              className={styles.plus}
              aria-label={t('patchGrid.addUniverse')}
              title={t('patchGrid.addUniverse')}
              onClick={() => setAdding(true)}
            >
              +
            </button>
          )}
        </div>
        {unpatchedRows.length > 0 ? (
          <button
            type="button"
            className={styles.chip}
            aria-expanded={unpatchedOpen}
            data-testid="patch-unpatched-chip"
            onClick={() => setUnpatchedOpen((open) => !open)}
          >
            {t('patchGrid.unpatchedChip', { count: unpatchedRows.length })}
          </button>
        ) : null}
      </div>

      {unpatchedOpen && unpatchedRows.length > 0 ? (
        <div className={styles.unpatched} role="group" aria-label={t('patchGrid.unpatchedList')}>
          <ul className={styles.unpatchedList}>
            {unpatchedRows.map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  className={`${styles.unpatchedItem} ${selected.has(row.id) ? styles.unpatchedSelected : ''}`}
                  aria-pressed={selected.has(row.id)}
                  draggable={canDrag && onDropPayload !== undefined}
                  title={`${row.number} ${row.name}${row.profileLabel ? ` · ${row.profileLabel}` : ''}`}
                  onContextMenu={fixtureMenu.onContextMenu(row.id)}
                  onKeyDown={(event) =>
                    void fixtureMenu.onKeyDown(event, event.currentTarget, row.id)
                  }
                  onDragStart={(event) =>
                    writePatchDrag(
                      event.dataTransfer,
                      { kind: 'fixture', id: row.id },
                      {
                        footprint: Math.max(1, row.footprint),
                        label: `${row.number} ${row.name}`,
                        modeName: null,
                        fixtureId: row.id,
                      },
                    )
                  }
                  onClick={(event) =>
                    onSelectionChange(
                      event.ctrlKey || event.metaKey || event.shiftKey
                        ? selected.has(row.id)
                          ? selection.filter((id) => id !== row.id)
                          : [...selection, row.id]
                        : [row.id],
                    )
                  }
                >
                  <span className={styles.itemNumber}>{row.number}</span> {row.name}
                </button>
              </li>
            ))}
          </ul>
          {canDrag && onDropPayload ? (
            <p className={styles.note}>{t('patchGrid.unpatchedHint')}</p>
          ) : null}
        </div>
      ) : null}

      <div
        className={`${styles.statusRow} ${selection.length > 0 ? styles.statusSelected : ''}`}
        role={selection.length > 0 ? 'region' : undefined}
        aria-label={selection.length > 0 ? t('patchGrid.selectionBar') : undefined}
        data-testid="patch-selection-bar"
      >
        {dropStatus ? (
          <span
            className={`${styles.dropStatus} ${dropStatus.ok ? styles.dropFits : styles.dropNoFit}`}
            role="status"
            data-testid="patch-drop-status"
            data-fit={dropStatus.ok ? 'ok' : 'bad'}
          >
            {dropStatus.ok ? null : <WarningIcon size={14} />}
            {dropStatus.text}
          </span>
        ) : selection.length > 0 ? (
          <>
            <span className={styles.selectionCount} aria-live="polite">
              {t('patchGrid.selected', { count: selection.length })}
            </span>
            <span className={styles.spacer} />
            {canEdit && onReaddress ? (
              <Button disabled={busy} onClick={onReaddress}>
                {t('patchGrid.readdress')}
              </Button>
            ) : null}
            {canEdit && onDeleteSelected ? (
              <Button variant="danger" disabled={busy} onClick={onDeleteSelected}>
                {t('patchGrid.deleteSelected')}
              </Button>
            ) : null}
            <Button variant="ghost" onClick={() => onSelectionChange([])}>
              {t('patchGrid.clear')}
            </Button>
          </>
        ) : (
          <>
            <span
              className={styles.summary}
              aria-live="polite"
              data-testid="patch-universe-summary"
            >
              {t('patchView.summary', { universe, used: UNIVERSE_SIZE - free, free })}
              {runs.length > 0 ? (
                <strong className={styles.summaryWarn}>
                  {' · '}
                  {t('patchView.overlaps', { count: runs.length })}
                </strong>
              ) : null}
            </span>
            <span className={styles.spacer} />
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
                <span className={`${styles.swatch} ${styles.swatchSelected}`} aria-hidden="true" />
                {t('patchGrid.legendSelected')}
              </li>
              <li>
                <span className={`${styles.swatch} ${styles.swatchOverlap}`} aria-hidden="true" />
                {t('patchView.legendOverlap')}
              </li>
            </ul>
          </>
        )}
      </div>

      <div className={styles.scroll}>
        <div
          ref={gridRef}
          id="patch-grid-panel"
          role="tabpanel"
          aria-label={t('patchGrid.gridLabel', { n: universe })}
          className={styles.grid}
          style={gridStyle}
          data-universe={universe}
          onKeyDown={onKeyDown}
          onClick={onClick}
          onContextMenu={onContextMenu}
          onDoubleClick={onDoubleClick}
          onPointerOver={onPointerOver}
          onPointerLeave={() => setHover(null)}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => endDrag(true)}
          onPointerCancel={() => endDrag(false)}
          onDragEnter={onDragOver}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          {cellNodes}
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
      {notice ? (
        <p className={styles.moveError} role="alert">
          {notice}
        </p>
      ) : null}
      <p className={styles.note}>{canEdit ? t('patchGrid.hintEdit') : t('patchGrid.hintView')}</p>
      {fixtureMenu.menu}
    </div>
  );
}
