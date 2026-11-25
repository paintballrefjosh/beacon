import { useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { addFixturesPopup, useAddFixturesPopup } from '../state/add-fixtures-popup.js';
import { PortalContainerContext } from '../ui/dialog.js';
import { CloseIcon } from '../ui/icons.js';
import { AddFixturesForm } from './add-fixtures-form.js';
import type { FixtureChoice } from './add-fixtures-form.js';
import styles from './add-fixtures-dialog.module.css';

export type { FixtureChoice };

export interface AddFixturesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open with this fixture type already chosen. */
  initialChoice?: FixtureChoice | undefined;
  /** ... in this mode (index into the profile's modes). */
  initialModeIndex?: number | undefined;
  /** ... at this universe and address. */
  initialUniverse?: number | undefined;
  initialAddress?: number | undefined;
}

/**
 * "Add fixtures" as a popup. The form is the one the Add fixtures panel has. The popup does not
 * hide what it is about: it hangs on the right edge of the window and dims everything except the
 * patch grid and its universe tabs, which stay bright and usable next to it (the new fixtures are
 * outlined there with their names, red where an address is taken) and a click on a free address
 * of the grid sets the start address. Esc or the close button dismisses it. The form is mounted
 * fresh each time it opens, so it always starts from a clean form.
 */
export function AddFixturesDialog({
  open,
  onOpenChange,
  initialChoice,
  initialModeIndex,
  initialUniverse,
  initialAddress,
}: AddFixturesDialogProps) {
  const { t } = useTranslation();
  const container = useContext(PortalContainerContext);
  const titleId = useId();
  const popup = useRef<HTMLElement>(null);
  // Esc closes the popup when the focus is in it, or nowhere (it was on an option that went away
  // when the type was chosen); an Esc meant for another control is left to it.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as Node | null;
      const doc = popup.current?.ownerDocument ?? document;
      if (target === doc.body || (target && popup.current?.contains(target))) {
        onOpenChange(false);
      }
    };
    const doc = popup.current?.ownerDocument ?? document;
    doc.addEventListener('keydown', onKeyDown);
    return () => doc.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);
  if (!open) return null;
  const body = (
    <>
      <Spotlight popup={popup} />
      <aside
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        className={styles.popup}
        data-testid="add-fixtures-popup"
        ref={popup}
      >
        <header className={styles.header}>
          <h2 id={titleId} className={styles.title}>
            {t('addFixtures.title')}
          </h2>
          <button
            type="button"
            className={styles.close}
            aria-label={t('common.close')}
            onClick={() => onOpenChange(false)}
          >
            <CloseIcon size={16} />
          </button>
        </header>
        <div className={styles.body}>
          <AddFixturesForm
            variant="dialog"
            initialChoice={initialChoice}
            initialModeIndex={initialModeIndex}
            initialPlacement={
              initialUniverse !== undefined && initialAddress !== undefined
                ? { universe: initialUniverse, address: initialAddress }
                : undefined
            }
            onDone={() => onOpenChange(false)}
            onCancel={() => onOpenChange(false)}
          />
        </div>
      </aside>
    </>
  );
  return createPortal(body, container ?? document.body);
}

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

const PAD = 4;

/** The patch grid on screen in this window (a grid in a hidden tab has no size), padded a little. */
function gridBox(doc: Document): Box | null {
  for (const el of doc.querySelectorAll<HTMLElement>('[data-testid="patch-grid"]')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      return {
        top: r.top - PAD,
        left: r.left - PAD,
        width: r.width + 2 * PAD,
        height: r.height + 2 * PAD,
      };
    }
  }
  return null;
}

/**
 * Dims the window around the patch grid while the popup is open. The grid moves when panels are
 * resized, docked or scrolled, so its box is checked every frame (cheap: one rect read) and only
 * a change re-renders.
 */
function Spotlight({ popup }: { popup: RefObject<HTMLElement | null> }) {
  const [box, setBox] = useState<Box | null>(null);
  useEffect(() => {
    let frame = 0;
    let last = '';
    let win: Window = window;
    const tick = () => {
      const doc = popup.current?.ownerDocument ?? document;
      win = doc.defaultView ?? window;
      const next = gridBox(doc);
      const key = next ? `${next.top},${next.left},${next.width},${next.height}` : '';
      if (key !== last) {
        last = key;
        setBox(next);
      }
      frame = win.requestAnimationFrame(tick);
    };
    tick();
    return () => win.cancelAnimationFrame(frame);
  }, [popup]);
  const style = box ?? { top: 0, left: 0, width: 0, height: 0 };
  return (
    <div
      className={styles.spotlight}
      style={style}
      aria-hidden="true"
      data-testid="add-fixtures-dim"
    />
  );
}

/** Every mounted host, oldest first: only the first draws the popup (one popup per window). */
const hosts: symbol[] = [];
const hostListeners = new Set<() => void>();
const emitHosts = () => {
  for (const listener of [...hostListeners]) listener();
};
let hostSnapshot: symbol | undefined;
const subscribeHosts = (listener: () => void) => {
  hostListeners.add(listener);
  return () => hostListeners.delete(listener);
};

/**
 * Draws the Add fixtures popup when something asks for it (`openAddFixtures`). The Library, the
 * Patch panel and the workspace each mount one, so the popup works wherever the entry point is
 * on its own; the first one mounted draws, the others stay empty.
 */
export function AddFixturesHost() {
  const [id] = useState(() => Symbol('add-fixtures-host'));
  useEffect(() => {
    hosts.push(id);
    hostSnapshot = hosts[0];
    emitHosts();
    return () => {
      hosts.splice(hosts.indexOf(id), 1);
      hostSnapshot = hosts[0];
      emitHosts();
    };
  }, [id]);
  const first = useSyncExternalStore(
    subscribeHosts,
    () => hostSnapshot,
    () => hostSnapshot,
  );
  const popup = useAddFixturesPopup();
  if (first !== id) return null;
  return (
    <AddFixturesDialog
      key={popup.rev}
      open={popup.open}
      onOpenChange={(open) => {
        if (!open) addFixturesPopup.close();
      }}
      initialChoice={popup.initial.choice}
      initialModeIndex={popup.initial.modeIndex}
      initialUniverse={popup.initial.universe}
      initialAddress={popup.initial.address}
    />
  );
}
