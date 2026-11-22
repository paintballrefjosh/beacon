import * as RadixDialog from '@radix-ui/react-dialog';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../ui/button.js';
import dialog from '../ui/dialog.module.css';
import { ConfirmDialog } from '../ui/dialog.js';
import { CloseIcon } from '../ui/icons.js';
import { restoreMenuFocus } from '../workspace/menu-focus.js';
import { groupSections } from './registry.js';
import type { SettingsSection } from './section-definition.js';
import { UnsavedReporterContext } from './unsaved.js';
import styles from './settings-window.module.css';

/** Below this width the window is full-screen and the sidebar becomes a menu. */
const NARROW_QUERY = '(max-width: 720px)';

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => matches());
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(NARROW_QUERY);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return narrow;
}

function matches(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches;
}

export interface SettingsWindowProps {
  open: boolean;
  /** The sections this user may open, in menu order. */
  sections: readonly SettingsSection[];
  current: SettingsSection | null;
  /** The user picked a section in the sidebar. */
  onSelect: (id: string) => void;
  /** Escape, the close button. The host decides whether unsaved edits get in the way. */
  onClose: () => void;
  /** The screen on show reports unsaved edits through this. */
  onUnsavedChange: (dirty: boolean) => void;
  /** A switch or close is waiting for an answer about unsaved edits. */
  confirming: boolean;
  onKeepEditing: () => void;
  onDiscard: () => void;
}

/**
 * The Settings window: a large modal like a desktop application's preferences. A title bar with
 * a close button, a sidebar of sections grouped Setup and Admin (a menu on a narrow screen) and
 * the section itself, which is the component that used to be a dockable panel.
 *
 * Dialogs a section opens (new user, new token) are ordinary Radix dialogs: they portal to the
 * page body after the window and stack above it, and Escape closes only the top one.
 */
export function SettingsWindow(props: SettingsWindowProps) {
  const { t } = useTranslation();
  const { open, sections, current, onSelect, onClose, onUnsavedChange } = props;
  const narrow = useNarrow();
  const navRef = useRef<HTMLElement>(null);
  const Body = current?.component;
  const groups = groupSections(sections);
  const title = t('settingsWindow.title');

  return (
    <>
      <RadixDialog.Root open={open} onOpenChange={(next) => !next && onClose()}>
        <RadixDialog.Portal>
          <RadixDialog.Overlay className={dialog.overlay} />
          <RadixDialog.Content
            className={styles.window}
            aria-describedby={undefined}
            data-testid="settings-window"
            // A window of its own: a click on the backdrop does not dismiss it.
            onPointerDownOutside={(event) => event.preventDefault()}
            onInteractOutside={(event) => event.preventDefault()}
            onOpenAutoFocus={(event) => {
              // Start on the selected section, not on the close button.
              const selected = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
              const select = navRef.current?.querySelector<HTMLElement>('select');
              const target = selected ?? select;
              if (target) {
                event.preventDefault();
                target.focus();
              }
            }}
            onCloseAutoFocus={restoreMenuFocus}
          >
            <div className={styles.titleBar}>
              <RadixDialog.Title className={styles.title}>{title}</RadixDialog.Title>
              <Button
                variant="ghost"
                className={styles.close}
                aria-label={t('settingsWindow.close')}
                title={t('settingsWindow.close')}
                data-testid="settings-close"
                onClick={onClose}
              >
                <CloseIcon size={18} />
              </Button>
            </div>
            <div className={styles.split}>
              <nav
                ref={navRef}
                className={styles.nav}
                aria-label={t('settingsWindow.sections')}
                data-testid="settings-nav"
              >
                {narrow ? (
                  <select
                    className={styles.picker}
                    aria-label={t('settingsWindow.section')}
                    value={current?.id ?? ''}
                    onChange={(event) => onSelect(event.target.value)}
                  >
                    {groups.map((group) => (
                      <optgroup key={group.id} label={t(`settingsWindow.groups.${group.id}`)}>
                        {group.sections.map((section) => (
                          <option key={section.id} value={section.id}>
                            {t(section.titleKey)}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                ) : (
                  groups.map((group) => (
                    <div
                      key={group.id}
                      role="group"
                      aria-labelledby={`settings-group-${group.id}`}
                      className={styles.group}
                    >
                      <div id={`settings-group-${group.id}`} className={styles.groupTitle}>
                        {t(`settingsWindow.groups.${group.id}`)}
                      </div>
                      {group.sections.map((section) => {
                        const Icon = section.icon;
                        const selected = section.id === current?.id;
                        return (
                          <button
                            key={section.id}
                            type="button"
                            className={styles.navItem}
                            aria-current={selected ? 'page' : undefined}
                            data-testid={`settings-nav-${section.id}`}
                            onClick={() => onSelect(section.id)}
                          >
                            <Icon size={18} />
                            <span>{t(section.titleKey)}</span>
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </nav>
              <section
                className={styles.content}
                aria-labelledby="settings-section-title"
                data-testid="settings-content"
              >
                {current && Body ? (
                  <>
                    <header className={styles.sectionHeader}>
                      <h2
                        id="settings-section-title"
                        className={styles.sectionTitle}
                        data-testid="settings-section-title"
                      >
                        {t(current.titleKey)}
                      </h2>
                      {current.descriptionKey ? (
                        <p className={styles.sectionHint}>{t(current.descriptionKey)}</p>
                      ) : null}
                    </header>
                    <div className={styles.body}>
                      <UnsavedReporterContext.Provider value={onUnsavedChange}>
                        <Body key={current.id} />
                      </UnsavedReporterContext.Provider>
                    </div>
                  </>
                ) : (
                  <p className={styles.empty} role="alert">
                    {t('settingsWindow.noAccess')}
                  </p>
                )}
              </section>
            </div>
          </RadixDialog.Content>
        </RadixDialog.Portal>
      </RadixDialog.Root>
      <ConfirmDialog
        open={props.confirming}
        onOpenChange={(next) => !next && props.onKeepEditing()}
        title={t('settingsWindow.unsaved.title')}
        message={t('settingsWindow.unsaved.message', {
          section: current ? t(current.titleKey) : title,
        })}
        confirmLabel={t('settingsWindow.unsaved.discard')}
        danger
        onConfirm={props.onDiscard}
      />
    </>
  );
}
