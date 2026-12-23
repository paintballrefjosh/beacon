import * as Menu from '@radix-ui/react-dropdown-menu';
import { useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useOpenCompliance } from '../api/limits.js';
import type { SettingsSection } from '../settings/section-definition.js';
import { rememberMenuTrigger } from './menu-focus.js';
import type { MenuActionId, MenuId, MenuSpec } from './menu-model.js';
import type { PageId } from './pages.js';
import { THEMES } from './theme.js';
import type { Theme } from './theme.js';
import menu from './menu.module.css';
import styles from './menu-bar.module.css';

export interface MenuBarProps {
  menus: readonly MenuSpec[];
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  onSection: (section: SettingsSection) => void;
  onAction: (action: MenuActionId) => void;
  /**
   * A menu item that goes to a workspace page (Setup, Control Surfaces: the Consoles page), and
   * shows a panel there when it names one (Setup, Art-Net Devices: the Patch page's tab).
   */
  onPage: (page: PageId, panel?: string) => void;
}

/** How many entries are open on the Compliance page. Asked for while the menu is open. */
function ComplianceCount() {
  const { t } = useTranslation();
  const count = useOpenCompliance();
  return count > 0 ? (
    <span className={styles.count} data-testid="compliance-count">
      <span aria-hidden="true">{count > 99 ? '99+' : count}</span>
      <span className="sr-only">{t('compliance.openCount', { count })}</span>
    </span>
  ) : null;
}

type OpenedBy = 'pointer' | 'hover' | 'keyboard';

/**
 * A desktop-style menu bar: text menus across the top, one open at a time.
 *
 * - ARIA: a `menubar` of `menuitem` titles, each opening a `menu`. Only one title is in the tab
 *   order; Left and Right move between titles, Down (Enter, Space) opens, Escape closes and
 *   returns to the title, Up and Down and the first letter move within a menu.
 * - Once a menu is open, moving the pointer over another title opens that one instead, and Left
 *   and Right inside a menu step to the neighbouring menu, as in any desktop application.
 * - The menus are Radix dropdown menus (positioning, collision handling, focus and typeahead);
 *   this component only coordinates which one is open.
 */
export function MenuBar({
  menus,
  theme,
  onThemeChange,
  onSection,
  onAction,
  onPage,
}: MenuBarProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<MenuId | null>(null);
  const [stop, setStop] = useState<MenuId | null>(menus[0]?.id ?? null);
  const openRef = useRef(open);
  openRef.current = open;
  const openedBy = useRef<OpenedBy>('pointer');
  const triggers = useRef(new Map<MenuId, HTMLButtonElement>());

  // A menu that disappears (a permission changed) must not leave the bar without a tab stop.
  const stopId = menus.some((entry) => entry.id === stop) ? stop : (menus[0]?.id ?? null);

  const ids = menus.map((entry) => entry.id);
  const neighbour = (from: MenuId, step: 1 | -1 | 'first' | 'last'): MenuId | undefined => {
    if (step === 'first') return ids[0];
    if (step === 'last') return ids.at(-1);
    return ids[(ids.indexOf(from) + step + ids.length) % ids.length];
  };

  const goTo = (id: MenuId, keepOpen: boolean, by: OpenedBy) => {
    setStop(id);
    if (keepOpen) {
      openedBy.current = by;
      setOpen(id);
    }
    triggers.current.get(id)?.focus();
  };

  const onTriggerKeyDown = (id: MenuId, event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step =
      event.key === 'ArrowRight'
        ? 1
        : event.key === 'ArrowLeft'
          ? -1
          : event.key === 'Home'
            ? 'first'
            : event.key === 'End'
              ? 'last'
              : null;
    if (step !== null) {
      event.preventDefault();
      const next = neighbour(id, step);
      if (next) goTo(next, open !== null, 'keyboard');
    } else if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      openedBy.current = 'keyboard';
    }
  };

  // Escape, a click outside and picking an item all end in `onOpenChange(false)`.
  const onOpenChange = (id: MenuId, next: boolean) => {
    if (next) {
      setStop(id);
      setOpen(id);
    } else setOpen((current) => (current === id ? null : current));
  };

  const onTriggerPointerDown = (id: MenuId, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || event.ctrlKey) return;
    // Radix would toggle; the bar decides instead: a press opens, and a press on a menu the user
    // opened by pressing closes it again, but one that only opened under the pointer stays.
    event.preventDefault();
    event.currentTarget.focus();
    setStop(id);
    if (open === id && openedBy.current !== 'hover') {
      setOpen(null);
    } else {
      openedBy.current = 'pointer';
      setOpen(id);
    }
  };

  const onTriggerPointerEnter = (id: MenuId, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === 'touch' || openRef.current === null || openRef.current === id) return;
    openedBy.current = 'hover';
    setStop(id);
    setOpen(id);
  };

  const triggerOf = (id: MenuId) => triggers.current.get(id) ?? null;

  return (
    <div role="menubar" aria-label={t('menuBar.label')} className={styles.bar}>
      {menus.map((spec) => (
        <Menu.Root
          key={spec.id}
          modal={false}
          open={open === spec.id}
          onOpenChange={(next) => onOpenChange(spec.id, next)}
        >
          <Menu.Trigger asChild>
            <button
              type="button"
              role="menuitem"
              className={styles.title}
              tabIndex={stopId === spec.id ? 0 : -1}
              data-testid={`menu-${spec.id}`}
              ref={(element) => {
                if (element) triggers.current.set(spec.id, element);
                else triggers.current.delete(spec.id);
              }}
              onKeyDown={(event) => onTriggerKeyDown(spec.id, event)}
              onPointerDown={(event) => onTriggerPointerDown(spec.id, event)}
              onPointerEnter={(event) => onTriggerPointerEnter(spec.id, event)}
            >
              {t(spec.labelKey)}
            </button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content
              className={`${menu.content} ${styles.content}`}
              align="start"
              sideOffset={2}
              collisionPadding={8}
              data-testid={`menu-${spec.id}-content`}
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey) return;
                if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                  event.preventDefault();
                  const next = neighbour(spec.id, event.key === 'ArrowRight' ? 1 : -1);
                  if (next && next !== spec.id) {
                    openedBy.current = 'keyboard';
                    setStop(next);
                    setOpen(next);
                  }
                }
              }}
              onInteractOutside={(event) => {
                // The titles handle their own presses (see `onTriggerPointerDown`).
                const target = event.target;
                if (target instanceof Node && triggerOf(spec.id)?.contains(target)) {
                  event.preventDefault();
                }
              }}
              onCloseAutoFocus={(event) => {
                // Moving to a neighbouring menu keeps focus inside that menu; only a menu that
                // closes for good hands focus back to its title.
                event.preventDefault();
                if (openRef.current === null) triggerOf(spec.id)?.focus();
              }}
            >
              {spec.entries.map((entry, index) => {
                switch (entry.kind) {
                  case 'separator':
                    return <Menu.Separator key={`sep-${index}`} className={menu.separator} />;
                  case 'section': {
                    const Icon = entry.section.icon;
                    return (
                      <Menu.Item
                        key={entry.section.id}
                        className={`${menu.item} ${styles.window}`}
                        data-testid={`menu-item-${entry.section.id}`}
                        onSelect={() => {
                          rememberMenuTrigger(triggerOf(spec.id));
                          onSection(entry.section);
                        }}
                      >
                        <Icon />
                        <span>{t(entry.section.titleKey)}</span>
                      </Menu.Item>
                    );
                  }
                  case 'page': {
                    const Icon = entry.icon;
                    return (
                      <Menu.Item
                        key={entry.id}
                        className={menu.item}
                        data-testid={`menu-item-${entry.id}`}
                        onSelect={() => {
                          // Nothing opens over the page, so focus goes back to the page itself.
                          rememberMenuTrigger(null);
                          if (entry.panel) onPage(entry.page, entry.panel);
                          else onPage(entry.page);
                        }}
                      >
                        <Icon />
                        <span>{t(entry.labelKey)}</span>
                        {entry.id === 'compliance' ? <ComplianceCount /> : null}
                      </Menu.Item>
                    );
                  }
                  case 'action': {
                    const Icon = entry.icon;
                    return (
                      <Menu.Item
                        key={entry.id}
                        className={menu.item}
                        data-testid={`menu-item-${entry.id}`}
                        onSelect={() => {
                          rememberMenuTrigger(triggerOf(spec.id));
                          onAction(entry.id);
                        }}
                      >
                        <Icon />
                        <span className={menu.itemText}>{t(entry.labelKey)}</span>
                      </Menu.Item>
                    );
                  }
                  case 'theme':
                    return (
                      <Menu.Group key="theme" aria-label={t('topBar.theme')}>
                        <Menu.Label className={menu.label}>{t('topBar.theme')}</Menu.Label>
                        <Menu.RadioGroup
                          value={theme}
                          onValueChange={(value) => onThemeChange(value as Theme)}
                        >
                          {THEMES.map((name) => (
                            <Menu.RadioItem key={name} value={name} className={menu.item}>
                              <span className={menu.check}>
                                <Menu.ItemIndicator>✓</Menu.ItemIndicator>
                              </span>
                              {t(`theme.${name}`)}
                            </Menu.RadioItem>
                          ))}
                        </Menu.RadioGroup>
                      </Menu.Group>
                    );
                }
              })}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      ))}
    </div>
  );
}
