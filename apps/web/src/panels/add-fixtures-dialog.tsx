import { useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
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
 * hide what it is about: it hangs on the right edge of the window as a side sheet with no
 * overlay, so the universe grid stays visible and usable next to it (the new fixtures are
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
  );
  return createPortal(body, container ?? document.body);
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
