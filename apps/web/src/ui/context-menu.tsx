import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import menu from '../workspace/menu.module.css';
import styles from './context-menu.module.css';
import { PortalContainerContext } from './dialog.js';

export interface ContextMenuItem {
  id: string;
  label: string;
  /** The shortcut shown at the right ("Ctrl+C"). */
  shortcut?: string;
  disabled?: boolean;
  /** A separator is drawn above this item. */
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ContextMenuProps {
  /** Where the pointer was (viewport coordinates). */
  x: number;
  y: number;
  label: string;
  items: readonly ContextMenuItem[];
  onClose: () => void;
}

/**
 * A menu that opens at the pointer (a right-click). Up / Down / Home / End move, Enter or Space
 * picks, Escape and a click elsewhere close it. Radix has no context menu in this app, and a
 * dropdown cannot be anchored to a point, so this is the small amount of it that is needed.
 */
export function ContextMenu(props: ContextMenuProps) {
  const container = useContext(PortalContainerContext);
  const root = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: props.x, top: props.y });
  const { onClose } = props;

  // Keep the menu on the screen: open it to the left / above the pointer near an edge.
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const win = element.ownerDocument.defaultView ?? window;
    const rect = element.getBoundingClientRect();
    const margin = 8;
    setPosition({
      left: Math.max(margin, Math.min(props.x, win.innerWidth - rect.width - margin)),
      top: Math.max(margin, Math.min(props.y, win.innerHeight - rect.height - margin)),
    });
    element.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])')?.focus();
  }, [props.x, props.y]);

  useEffect(() => {
    const element = root.current;
    const doc = element?.ownerDocument ?? document;
    const win = doc.defaultView ?? window;
    const away = (event: Event) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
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

  const move = (direction: 1 | -1 | 'first' | 'last') => {
    const entries = [
      ...(root.current?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])',
      ) ?? []),
    ];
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

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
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
      case 'Escape':
      case 'Tab':
        event.preventDefault();
        event.stopPropagation();
        onClose();
        break;
      default:
        break;
    }
  };

  const body = (
    <div
      ref={root}
      className={`${menu.content} ${styles.root}`}
      role="menu"
      aria-label={props.label}
      style={{ left: position.left, top: position.top }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      {props.items.map((item) => (
        <div key={item.id} role="none">
          {item.separatorBefore ? <div className={menu.separator} role="separator" /> : null}
          <button
            type="button"
            role="menuitem"
            className={`${menu.item} ${styles.item}`}
            aria-disabled={item.disabled ? 'true' : undefined}
            data-id={item.id}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
          >
            <span className={styles.label}>{item.label}</span>
            {item.shortcut ? <kbd className={styles.shortcut}>{item.shortcut}</kbd> : null}
          </button>
        </div>
      ))}
    </div>
  );
  return createPortal(body, container ?? document.body);
}
