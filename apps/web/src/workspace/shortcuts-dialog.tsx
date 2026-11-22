import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMe } from '../api/session.js';
import {
  SHORTCUT_DEFINITIONS,
  bindingFromEvent,
  bindingParts,
  findConflicts,
  shortcutDefinition,
  shortcutStoreFor,
  useShortcutBindings,
  validateBinding,
} from '../state/shortcut-registry.js';
import type { ShortcutAction } from '../state/shortcut-registry.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { restoreMenuFocus } from './menu-focus.js';
import styles from './shortcuts-dialog.module.css';

/** One key press shown as keycaps ("Shift" "Space"). */
export function KeyCaps({ binding }: { binding: string }) {
  const { t, i18n } = useTranslation();
  const parts = bindingParts(binding);
  return (
    <span className={styles.caps}>
      {parts.map((part, index) => {
        const key = `shortcuts.keys.${part}`;
        return (
          <kbd key={`${part}-${index}`} className={styles.key}>
            {i18n.exists(key) ? t(key as never) : part}
          </kbd>
        );
      })}
    </span>
  );
}

interface Pending {
  action: ShortcutAction;
  binding: string;
  conflicts: ShortcutAction[];
}

/**
 * The Shortcuts dialog: rebind an action by pressing the new keys, clear or reset it. A key
 * that another action already uses is not taken silently: the dialog names the other action
 * and asks before moving the key over.
 */
export function ShortcutsDialog(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation();
  const userId = useMe().actor.id;
  const store = shortcutStoreFor(userId);
  const bindings = useShortcutBindings(userId);
  const [capturing, setCapturing] = useState<ShortcutAction | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [error, setError] = useState<string | null>(null);
  const captureBox = useRef<HTMLSpanElement>(null);

  const labelOf = (action: ShortcutAction) => t(shortcutDefinition(action).labelKey);

  // Leaving the dialog ends any capture.
  useEffect(() => {
    if (!props.open) {
      setCapturing(null);
      setPending(null);
      setError(null);
    }
  }, [props.open]);

  // While capturing, the next key press (with its modifiers) becomes the binding.
  useEffect(() => {
    if (!capturing) return;
    captureBox.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        setCapturing(null);
        return;
      }
      const binding = bindingFromEvent(event);
      if (!binding) return; // a modifier on its own: wait for the key
      event.preventDefault();
      event.stopPropagation();
      const invalid = validateBinding(binding);
      if (invalid) {
        setError(t(invalid));
        return;
      }
      setError(null);
      const conflicts = findConflicts(store.get(), capturing, binding);
      if (conflicts.length > 0) {
        setPending({ action: capturing, binding, conflicts });
      } else {
        store.assign(capturing, binding);
      }
      setCapturing(null);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [capturing, store, t]);

  const startCapture = (action: ShortcutAction) => {
    setPending(null);
    setError(null);
    setCapturing(action);
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t('shortcuts.title')}
      onCloseAutoFocus={restoreMenuFocus}
      description={t('shortcuts.description')}
      wide
      onEscapeKeyDown={(event) => {
        if (capturing) event.preventDefault();
      }}
      footer={
        <>
          <Button size="touch" onClick={() => store.resetAll()}>
            {t('shortcuts.resetAll')}
          </Button>
          <Button size="touch" variant="primary" onClick={() => props.onOpenChange(false)}>
            {t('common.done')}
          </Button>
        </>
      }
    >
      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
      {pending ? (
        <div className={styles.conflict} role="alert">
          <span>
            {t('shortcuts.conflict', {
              binding: bindingParts(pending.binding).join('+'),
              others: pending.conflicts.map(labelOf).join(', '),
            })}
          </span>
          <span className={styles.conflictActions}>
            <Button
              size="touch"
              variant="primary"
              onClick={() => {
                store.assign(pending.action, pending.binding, pending.conflicts);
                setPending(null);
              }}
            >
              {t('shortcuts.moveHere', { action: labelOf(pending.action) })}
            </Button>
            <Button size="touch" onClick={() => setPending(null)}>
              {t('common.cancel')}
            </Button>
          </span>
        </div>
      ) : null}
      <ul className={styles.list} aria-label={t('shortcuts.listLabel')}>
        {SHORTCUT_DEFINITIONS.map((definition) => {
          const keys = bindings[definition.action];
          const isCapturing = capturing === definition.action;
          return (
            <li key={definition.action} className={styles.row} data-action={definition.action}>
              <span className={styles.what}>
                <span className={styles.name}>{t(definition.labelKey)}</span>
                <span className={styles.hint}>{t(definition.hintKey)}</span>
              </span>
              <span className={styles.binding}>
                {isCapturing ? (
                  <span ref={captureBox} tabIndex={-1} className={styles.capture} role="status">
                    {t('shortcuts.pressKeys')}
                  </span>
                ) : keys.length > 0 ? (
                  keys.map((binding, index) => (
                    <span key={binding} className={styles.alt}>
                      {index > 0 ? <span className={styles.or}>{t('shortcuts.or')}</span> : null}
                      <KeyCaps binding={binding} />
                    </span>
                  ))
                ) : (
                  <span className={styles.unbound}>{t('shortcuts.unbound')}</span>
                )}
              </span>
              <span className={styles.actions}>
                <Button
                  size="touch"
                  aria-label={t('shortcuts.changeOf', { action: t(definition.labelKey) })}
                  onClick={() =>
                    isCapturing ? setCapturing(null) : startCapture(definition.action)
                  }
                >
                  {isCapturing ? t('common.cancel') : t('shortcuts.change')}
                </Button>
                <Button
                  size="touch"
                  variant="ghost"
                  disabled={keys.length === 0}
                  aria-label={t('shortcuts.clearOf', { action: t(definition.labelKey) })}
                  onClick={() => store.set(definition.action, [])}
                >
                  {t('shortcuts.clear')}
                </Button>
                <Button
                  size="touch"
                  variant="ghost"
                  disabled={!store.isCustom(definition.action)}
                  aria-label={t('shortcuts.resetOf', { action: t(definition.labelKey) })}
                  onClick={() => store.reset(definition.action)}
                >
                  {t('shortcuts.reset')}
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}
