import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import menu from '../workspace/menu.module.css';
import styles from './context-menu.module.css';
import { toZoomed } from '../state/ui-zoom.js';
import { PortalContainerContext } from './dialog.js';

export interface ContextMenuItem {
  id: string;
  label: string;
  /** The shortcut shown at the right ("Ctrl+C"). */
  shortcut?: string;
  disabled?: boolean;
  /** A tooltip; for a disabled item it says why. */
  title?: string;
  /** A separator is drawn above this item. */
  separatorBefore?: boolean;
  /** Runs when the item is picked (an item with a `submenu` only opens it). */
  onSelect?: () => void;
  /** A second level, opened to the side (hover, click, Right arrow or Enter). */
  submenu?: readonly ContextMenuItem[];
}

export interface ContextMenuProps {
  /** Where the pointer was (viewport coordinates). */
  x: number;
  y: number;
  label: string;
  /** A small caption above the items ("3 fixtures"). */
  heading?: string;
  items: readonly ContextMenuItem[];
  onClose: () => void;
}

const ENTRY = '[role="menuitem"]:not([aria-disabled="true"])';
const MARGIN = 8;

interface OpenSub {
  id: string;
  /** Move the keyboard focus into it (opened with the keyboard or a click). */
  focus: boolean;
}

/** The button of the item `id` inside a menu element. */
const itemOf = (menuElement: HTMLElement | null | undefined, id: string): HTMLElement | null =>
  [...(menuElement?.querySelectorAll<HTMLElement>('[data-id]') ?? [])].find(
    (element) => element.getAttribute('data-id') === id,
  ) ?? null;

/**
 * A menu that opens at the pointer (a right-click). Up / Down / Home / End move, Enter or Space
 * picks, Escape and a click elsewhere close it. An item can carry a `submenu`, shown as a second
 * menu beside it. Radix has no context menu in this app, and a dropdown cannot be anchored to a
 * point, so this is the small amount of it that is needed.
 */
export function ContextMenu(props: ContextMenuProps) {
  const container = useContext(PortalContainerContext);
  const root = useRef<HTMLDivElement>(null);
  const flyout = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: props.x, top: props.y });
  const [sub, setSub] = useState<OpenSub | null>(null);
  const [subPosition, setSubPosition] = useState<{ left: number; top: number } | null>(null);
  const { onClose } = props;
  // Positions are measured on screen; the interface zoom scales `left`/`top`.
  const doc = container?.ownerDocument ?? document;
  const subItem = sub ? props.items.find((item) => item.id === sub.id) : undefined;

  // Keep the menu on the screen: open it to the left / above the pointer near an edge.
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const win = element.ownerDocument.defaultView ?? window;
    const rect = element.getBoundingClientRect();
    setPosition({
      left: Math.max(MARGIN, Math.min(props.x, win.innerWidth - rect.width - MARGIN)),
      top: Math.max(MARGIN, Math.min(props.y, win.innerHeight - rect.height - MARGIN)),
    });
    element.querySelector<HTMLElement>(ENTRY)?.focus();
  }, [props.x, props.y]);

  // The submenu sits beside its item, on the other side when there is no room.
  useLayoutEffect(() => {
    const element = flyout.current;
    const parent = sub ? itemOf(root.current, sub.id) : null;
    if (!element || !parent || !sub) {
      setSubPosition(null);
      return;
    }
    const win = element.ownerDocument.defaultView ?? window;
    const anchor = parent.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    const right = anchor.right - 2;
    const left =
      right + rect.width + MARGIN > win.innerWidth
        ? Math.max(MARGIN, anchor.left - rect.width + 2)
        : right;
    const top = Math.max(MARGIN, Math.min(anchor.top - 4, win.innerHeight - rect.height - MARGIN));
    setSubPosition({ left, top });
    if (sub.focus) element.querySelector<HTMLElement>(ENTRY)?.focus();
  }, [sub, position]);

  useEffect(() => {
    const element = root.current;
    const doc = element?.ownerDocument ?? document;
    const win = doc.defaultView ?? window;
    const away = (event: Event) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (root.current?.contains(target) || flyout.current?.contains(target))
      ) {
        return;
      }
      onClose();
    };
    doc.addEventListener('pointerdown', away, true);
    doc.addEventListener('contextmenu', away, true);
    win.addEventListener('blur', onClose);
    win.addEventListener('resize', onClose);
    doc.addEventListener('scroll', onClose, true);
    return () => {
      doc.removeEventListener('pointerdown', away, true);
      doc.removeEventListener('contextmenu', away, true);
      win.removeEventListener('blur', onClose);
      win.removeEventListener('resize', onClose);
      doc.removeEventListener('scroll', onClose, true);
    };
  }, [onClose]);

  /** The menu (the main one or the submenu) the keyboard focus is in. */
  const levelOf = (active: Element | null): HTMLElement | null =>
    active instanceof Element ? active.closest<HTMLElement>('[role="menu"]') : null;

  const move = (direction: 1 | -1 | 'first' | 'last') => {
    const level = levelOf(document.activeElement) ?? root.current;
    const entries = [...(level?.querySelectorAll<HTMLElement>(ENTRY) ?? [])];
    if (entries.length === 0) return;
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const next =
      direction === 'first'
        ? 0
        : direction === 'last'
          ? entries.length - 1
          : (at + direction + entries.length) % entries.length;
    entries[next]?.focus();
  };

  /** Close the submenu and put the focus back on its item; false when none was open. */
  const closeSub = (): boolean => {
    if (!sub) return false;
    const id = sub.id;
    setSub(null);
    itemOf(root.current, id)?.focus();
    return true;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const inSub = flyout.current !== null && levelOf(event.target as Element) === flyout.current;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        move(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        move(-1);
        break;
      case 'Home':
        event.preventDefault();
        move('first');
        break;
      case 'End':
        event.preventDefault();
        move('last');
        break;
      case 'ArrowRight': {
        const id = (event.target as HTMLElement).getAttribute?.('data-id');
        const item = props.items.find((i) => i.id === id);
        if (!inSub && item?.submenu && !item.disabled) {
          event.preventDefault();
          setSub({ id: item.id, focus: true });
        }
        break;
      }
      case 'ArrowLeft':
        if (inSub) {
          event.preventDefault();
          closeSub();
        }
        break;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        if (!(inSub && closeSub())) onClose();
        break;
      case 'Tab':
        event.preventDefault();
        event.stopPropagation();
        onClose();
        break;
      default:
        break;
    }
  };

  const entry = (item: ContextMenuItem, level: 'main' | 'sub') => {
    const parent = item.submenu !== undefined;
    return (
      <div key={item.id} role="none">
        {item.separatorBefore ? <div className={menu.separator} role="separator" /> : null}
        <button
          type="button"
          role="menuitem"
          className={`${menu.item} ${styles.item}`}
          aria-disabled={item.disabled ? 'true' : undefined}
          aria-haspopup={parent ? 'menu' : undefined}
          aria-expanded={parent ? sub?.id === item.id : undefined}
          title={item.title}
          data-id={item.id}
          onPointerEnter={() => {
            if (level !== 'main') return;
            // Hovering a parent opens its submenu (the keyboard focus stays where it is);
            // hovering any other item closes it.
            if (parent && !item.disabled) {
              setSub((now) => (now?.id === item.id ? now : { id: item.id, focus: false }));
            } else setSub(null);
          }}
          onClick={() => {
            if (item.disabled) return;
            if (parent) {
              setSub({ id: item.id, focus: true });
              return;
            }
            onClose();
            item.onSelect?.();
          }}
        >
          <span className={styles.label}>{item.label}</span>
          {item.shortcut ? <kbd className={styles.shortcut}>{item.shortcut}</kbd> : null}
          {parent ? (
            <span className={styles.arrow} aria-hidden="true">
              ▸
            </span>
          ) : null}
        </button>
      </div>
    );
  };

  const body = (
    <>
      <div
        ref={root}
        className={`${menu.content} ${styles.root}`}
        role="menu"
        aria-label={props.label}
        style={{ left: toZoomed(position.left, doc), top: toZoomed(position.top, doc) }}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => event.preventDefault()}
      >
        {props.heading ? (
          <div className={`${menu.label} ${styles.heading}`} role="presentation">
            {props.heading}
          </div>
        ) : null}
        {props.items.map((item) => entry(item, 'main'))}
      </div>
      {subItem?.submenu ? (
        <div
          ref={flyout}
          className={`${menu.content} ${styles.root}`}
          role="menu"
          aria-label={subItem.label}
          style={{
            left: subPosition ? toZoomed(subPosition.left, doc) : -9999,
            top: subPosition ? toZoomed(subPosition.top, doc) : -9999,
          }}
          onKeyDown={onKeyDown}
          onContextMenu={(event) => event.preventDefault()}
        >
          {subItem.submenu.map((item) => entry(item, 'sub'))}
        </div>
      ) : null}
    </>
  );
  return createPortal(body, container ?? document.body);
}
