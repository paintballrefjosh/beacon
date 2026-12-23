import * as Menu from '@radix-ui/react-dropdown-menu';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useShows, useStatus } from '../api/queries.js';
import { usePendingCount } from '../api/reviews.js';
import { useShowLock } from '../api/show-lock.js';
import { useAuth, useCan, useMe } from '../api/session.js';
import { availableLanguages, languageName, useLanguage } from '../i18n/index.js';
import { ConnectAiDialog } from '../panels/connect-ai-dialog.js';
import { useOpenPanel } from '../panels/open-panel.js';
import { availablePanels } from '../panels/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import { bindingParts, useShortcutBindings } from '../state/shortcut-registry.js';
import { ZOOM_STEPS, stepZoom, useUiZoom } from '../state/ui-zoom.js';
import { BeaconLogo } from '../ui/beacon-logo.js';
import { Button } from '../ui/button.js';
import { SparkleIcon } from '../ui/program-icons.js';
import { RedoIcon, UndoIcon } from '../ui/rig-icons.js';
import {
  LayoutIcon,
  LockIcon,
  LogoutIcon,
  MinusIcon,
  PlusIcon,
  UnlockIcon,
  UserIcon,
} from '../ui/icons.js';
import { useOpenSettings } from '../settings/settings-host.js';
import { AboutDialog } from './about-dialog.js';
import { MenuBar } from './menu-bar.js';
import { rememberMenuTrigger } from './menu-focus.js';
import { buildMenus, canSetUp } from './menu-model.js';
import { SetupGuide } from './setup-guide.js';
import { setupGuideState } from './setup-guide-state.js';
import { ChangeCredentialDialog } from './change-credential-dialog.js';
import { FileMenuDialogs, downloadShow } from './file-menu.js';
import type { FileDialog } from './file-menu.js';
import { PANEL_GROUPS, groupPanels } from './panel-groups.js';
import { PendingConsolesButton } from './pending-consoles-button.js';
import { PhoneRemoteDialog } from './phone-remote-dialog.js';
import { artnetRequests } from './artnet-request.js';
import { hashForPage, switcherPages } from './pages.js';
import type { PageDefinition, PageId } from './pages.js';
import type { Theme } from './theme.js';
import styles from './workspace.module.css';
import menu from './menu.module.css';

export interface TopBarProps {
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  onAddPanel: (definition: PanelDefinition) => void;
  /**
   * Whole-workspace layouts shared by every user (all pages, pop-outs). Omitted when the store
   * has none (no account): the menu then only has the per-page layouts.
   */
  sharedLayouts?: SharedLayoutMenu | null;
  layoutNames: readonly string[];
  onSaveLayoutAs: () => void;
  onSwitchLayout: (name: string) => void;
  onRenameLayout?: (name: string) => void;
  onDeleteLayout: (name: string) => void;
  onResetLayout: () => void;
  /** Admins: publish the layout on screen as a role default / withdraw one. `null`: not offered. */
  onPublishLayout?: ((mode: 'publish' | 'unpublish') => void) | null;
  /** Sign out (the workspace saves a pending layout first). Default: sign out at once. */
  onLogout?: () => void;
  /** Offer to enable multi-monitor placement (Window Management API). */
  onEnablePlacement: (() => void) | null;
  onOpenShortcuts: () => void;
  /** The pages this user sees, in order. Omitted (or a locked layout): no page tabs. */
  pages?: readonly PageDefinition[];
  activePage?: PageId;
  onSelectPage?: (page: PageId, panel?: string) => void;
  /** Keys of a page shortcut, for the tab's tooltip (e.g. `Ctrl+Alt+2`); `''` when unbound. */
  pageKeys?: (page: PageDefinition) => string;
  /** An administrator locked the layout: no Add panel or layout menus. */
  layoutLocked?: boolean;
  /** False while the saved layout is still being loaded: nothing to add panels to yet. */
  layoutReady?: boolean;
  /**
   * Undo/redo of the panel layout. Omitted (or a locked layout): no buttons, as nothing in the
   * layout can change.
   */
  layoutHistory?: {
    canUndo: boolean;
    canRedo: boolean;
    onUndo: () => void;
    onRedo: () => void;
  };
}

/** What the Layout menu needs for the shared layouts. */
export interface SharedLayoutMenu {
  layouts: readonly { id: string; name: string }[];
  /** The layout loaded on this computer, if it still exists. */
  activeId: string | null;
  /** What is on screen differs from the loaded layout. */
  modified: boolean;
  canEdit: boolean;
  onLoad: (id: string) => void;
  onSave: () => void;
  onSaveAs: () => void;
  onRename: (id: string) => void;
  onDelete: (id: string) => void;
  /** The menu was opened: look for layouts other computers saved. */
  onOpen: () => void;
}

function MenuButton({
  label,
  icon,
  children,
  testId,
  marked,
  markedLabel,
  onOpenChange,
}: {
  label: string;
  icon: ReactNode;
  children: ReactNode;
  testId?: string;
  /** A small dot after the label (the Layout menu: the arrangement has unsaved changes). */
  marked?: boolean;
  markedLabel?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const full = marked && markedLabel ? markedLabel : label;
  return (
    <Menu.Root {...(onOpenChange ? { onOpenChange } : {})}>
      <Menu.Trigger asChild>
        <Button
          size="touch"
          aria-label={full}
          title={full}
          {...(marked ? { 'data-modified': 'true' } : {})}
        >
          {icon}
          <span className={styles.menuLabel}>{label}</span>
          {marked ? <span className={styles.modifiedDot} aria-hidden="true" /> : null}
        </Button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          className={menu.content}
          align="end"
          sideOffset={6}
          collisionPadding={8}
          data-testid={testId}
        >
          {children}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** The shared layouts of the Layout menu: load one, save changes, save as new, rename, delete. */
function SharedLayoutItems({ shared }: { shared: SharedLayoutMenu }) {
  const { t } = useTranslation();
  const active = shared.layouts.find((entry) => entry.id === shared.activeId);
  return (
    <>
      <Menu.Label className={menu.label}>{t('layout.shared.heading')}</Menu.Label>
      {shared.layouts.length === 0 ? (
        <Menu.Label className={menu.label}>{t('layout.shared.none')}</Menu.Label>
      ) : (
        shared.layouts.map((entry) => (
          <Menu.CheckboxItem
            key={entry.id}
            className={menu.item}
            checked={entry.id === shared.activeId}
            onSelect={() => shared.onLoad(entry.id)}
            data-testid="shared-layout-item"
          >
            {entry.name}
            {entry.id === shared.activeId && shared.modified ? (
              <span className={menu.itemHint}>{t('layout.shared.modifiedMark')}</span>
            ) : entry.id === shared.activeId ? (
              <span className={menu.itemHint}>{t('layout.shared.active')}</span>
            ) : null}
          </Menu.CheckboxItem>
        ))
      )}
      {shared.canEdit ? (
        <>
          <Menu.Separator className={menu.separator} />
          {active && shared.modified ? (
            <Menu.Item className={menu.item} onSelect={shared.onSave}>
              {t('layout.shared.save', { name: active.name })}
            </Menu.Item>
          ) : null}
          <Menu.Item className={menu.item} onSelect={shared.onSaveAs}>
            {t('layout.shared.saveAs')}
          </Menu.Item>
          {shared.layouts.length > 0 ? (
            <>
              <Menu.Sub>
                <Menu.SubTrigger className={menu.item}>
                  {t('layout.shared.rename')} ›
                </Menu.SubTrigger>
                <Menu.Portal>
                  <Menu.SubContent className={menu.content} sideOffset={4}>
                    {shared.layouts.map((entry) => (
                      <Menu.Item
                        key={entry.id}
                        className={menu.item}
                        onSelect={() => shared.onRename(entry.id)}
                      >
                        {entry.name}
                      </Menu.Item>
                    ))}
                  </Menu.SubContent>
                </Menu.Portal>
              </Menu.Sub>
              <Menu.Sub>
                <Menu.SubTrigger className={menu.item}>
                  {t('layout.shared.delete')} ›
                </Menu.SubTrigger>
                <Menu.Portal>
                  <Menu.SubContent className={menu.content} sideOffset={4}>
                    {shared.layouts.map((entry) => (
                      <Menu.Item
                        key={entry.id}
                        className={menu.item}
                        onSelect={() => shared.onDelete(entry.id)}
                      >
                        {entry.name}
                      </Menu.Item>
                    ))}
                  </Menu.SubContent>
                </Menu.Portal>
              </Menu.Sub>
            </>
          ) : null}
        </>
      ) : null}
      <Menu.Separator className={menu.separator} />
    </>
  );
}

/**
 * The page switcher: Patch, 2D, 3D, Consoles, Custom. Plain links to `#/<page>` (so a middle
 * click or a bookmark opens that page), marked with `aria-current`. They are links, not ARIA
 * tabs, because the panels inside the pages have tabs of their own.
 */
function PageNav({
  pages,
  active,
  onSelect,
  keysOf,
}: {
  pages: readonly PageDefinition[];
  active: PageId | undefined;
  onSelect: (page: PageId) => void;
  keysOf?: (page: PageDefinition) => string;
}) {
  const { t } = useTranslation();
  return (
    <nav className={styles.pageNav} aria-label={t('pages.nav')} data-testid="page-nav">
      {switcherPages(pages, active).map((page) => {
        const Icon = page.icon;
        const keys = keysOf?.(page);
        return (
          <a
            key={page.id}
            href={hashForPage(page.id)}
            className={styles.pageTab}
            aria-current={page.id === active ? 'page' : undefined}
            aria-label={t(page.titleKey)}
            title={[t(page.descriptionKey), keys].filter(Boolean).join(' · ')}
            data-testid={`page-tab-${page.id}`}
            onClick={(event) => {
              // Plain clicks go through the workspace (it keeps the other pages mounted); a
              // modified click (new tab or window) is left to the browser.
              if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return;
              event.preventDefault();
              onSelect(page.id);
            }}
          >
            <Icon size={16} />
            <span>{t(page.titleKey)}</span>
          </a>
        );
      })}
    </nav>
  );
}

function ShowLockToggle() {
  const { t } = useTranslation();
  const lock = useShowLock();
  const { locked } = lock;

  if (!lock.canToggle) {
    return locked ? (
      <span
        className={`${styles.lockState} ${styles.locked}`}
        role="status"
        title={lock.lockedSummary ?? undefined}
      >
        <LockIcon /> {t('lock.locked')}
      </span>
    ) : null;
  }
  return (
    <Button
      size="touch"
      className={`${styles.lockToggle} ${locked ? styles.locked : ''}`}
      aria-pressed={locked}
      disabled={lock.busy || lock.loading}
      title={
        locked
          ? [lock.lockedSummary, t('lock.unlockHint')].filter(Boolean).join(' · ')
          : t('lock.lockHint')
      }
      onClick={lock.toggle}
    >
      {locked ? <LockIcon /> : <UnlockIcon />}
      <span>{locked ? t('lock.locked') : t('lock.unlocked')}</span>
    </Button>
  );
}

/** "AI: 3 to review": shown while AI changes wait for a person; opens the AI Review panel. */
function AiReviewButton() {
  const { t } = useTranslation();
  const can = useCan();
  const open = useOpenPanel();
  const count = usePendingCount();
  if (!can('program.edit') || count === 0) return null;
  return (
    <Button
      size="touch"
      className={styles.aiReview}
      title={t('aiReview.topBarTitle')}
      onClick={() => open('aiReview')}
    >
      <SparkleIcon />
      <span>{t('aiReview.topBar', { count })}</span>
    </Button>
  );
}

/** − 100 % +: scales the whole interface (CSS zoom); a click on the percentage goes back to 100 %. */
function ZoomControl() {
  const { t } = useTranslation();
  const [zoom, setZoom] = useUiZoom();
  const percent = Math.round(zoom * 100);
  return (
    <div className={styles.zoomButtons} role="group" aria-label={t('zoom.group')}>
      <Button
        variant="ghost"
        aria-label={t('zoom.out')}
        title={t('zoom.out')}
        disabled={zoom <= ZOOM_STEPS[0]}
        data-testid="zoom-out"
        onClick={() => setZoom(stepZoom(zoom, -1))}
      >
        <MinusIcon size={16} />
      </Button>
      <Button
        variant="ghost"
        className={styles.zoomLevel}
        title={t('zoom.reset', { percent })}
        aria-label={t('zoom.reset', { percent })}
        data-testid="zoom-level"
        onClick={() => setZoom(1)}
      >
        {percent}%
      </Button>
      <Button
        variant="ghost"
        aria-label={t('zoom.in')}
        title={t('zoom.in')}
        disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!}
        data-testid="zoom-in"
        onClick={() => setZoom(stepZoom(zoom, 1))}
      >
        <PlusIcon size={16} />
      </Button>
    </div>
  );
}

export function TopBar(props: TopBarProps) {
  const { t } = useTranslation();
  const auth = useAuth();
  const me = useMe();
  const can = useCan();
  const status = useStatus();
  const shows = useShows();
  const currentShow = shows.data?.find((show) => show.id === status.data?.currentShowId);
  const panels = availablePanels(can);
  const roleLabel = me.actor.role ? t(`roles.${me.actor.role}`) : t('roles.token');
  const [language, changeLanguage] = useLanguage();
  const languages = availableLanguages();
  const locked = props.layoutLocked === true || props.layoutReady === false;
  const [connectOpen, setConnectOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(() => canSetUp(can) && setupGuideState.isPending());
  const [credentialOpen, setCredentialOpen] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [fileDialog, setFileDialog] = useState<FileDialog | null>(null);
  const openSettings = useOpenSettings();
  const menus = buildMenus({
    can,
    layoutLocked: props.layoutLocked === true,
    // Until it is known, as if a show is open: a File menu that comes in later would push the
    // other menus aside just when they are clicked.
    showOpen: !status.data || !shows.data || Boolean(currentShow),
  });
  const bindings = useShortcutBindings(me.actor.id);
  const history = locked ? undefined : props.layoutHistory;
  const keysOf = (action: 'layoutUndo' | 'layoutRedo') => {
    const binding = bindings[action][0];
    return binding ? bindingParts(binding).join('+') : '';
  };
  const withKeys = (text: string, keys: string) => (keys ? `${text} (${keys})` : text);

  return (
    <header className={styles.topBar} data-testid="top-bar">
      <div className={styles.barStart} data-testid="top-bar-start">
        <span className={styles.brand}>
          <BeaconLogo size={28} />
          <span className={styles.brandName} data-testid="brand-name">
            {t('app.name')}
          </span>
        </span>
        <MenuBar
          menus={menus}
          theme={props.theme}
          onThemeChange={props.onThemeChange}
          onSection={(section) => {
            openSettings(section.id);
          }}
          onPage={(page, panel) => props.onSelectPage?.(page, panel)}
          onAction={(action) => {
            if (action === 'export') {
              rememberMenuTrigger(null);
              if (currentShow) downloadShow(currentShow.id);
            } else if (
              action === 'newShow' ||
              action === 'openShow' ||
              action === 'importShow' ||
              action === 'importParts' ||
              action === 'importVista' ||
              action === 'save' ||
              action === 'saveAs' ||
              action === 'newCuelist' ||
              action === 'openCuelist'
            ) {
              setFileDialog(action);
            } else if (action === 'phoneRemote') setRemoteOpen(true);
            else if (action === 'setupGuide') setGuideOpen(true);
            else if (action === 'artnetDevices') artnetRequests.request();
            else if (action === 'shortcuts') props.onOpenShortcuts();
            else if (action === 'about') setAboutOpen(true);
            else {
              // No dialog follows, so nothing needs focus back.
              rememberMenuTrigger(null);
              window.open('/api/docs', '_blank', 'noopener');
            }
          }}
        />
      </div>
      {props.pages && props.onSelectPage && !props.layoutLocked ? (
        <PageNav
          pages={props.pages}
          active={props.activePage}
          onSelect={props.onSelectPage}
          {...(props.pageKeys ? { keysOf: props.pageKeys } : {})}
        />
      ) : (
        <span aria-hidden="true" />
      )}
      <div className={styles.barEnd} data-testid="top-bar-end">
        <ShowLockToggle />
        <PendingConsolesButton onSetUp={() => props.onSelectPage?.('consoles')} />
        <span className={styles.showName} title={t('topBar.showName')}>
          {currentShow ? currentShow.name : t('topBar.noShow')}
        </span>
        <AiReviewButton />
        <ZoomControl />

        {history ? (
          <div className={styles.historyButtons} role="group" aria-label={t('layoutHistory.group')}>
            <Button
              size="touch"
              variant="ghost"
              className={styles.iconButton}
              disabled={!history.canUndo}
              aria-label={t('layoutHistory.undo')}
              title={
                history.canUndo
                  ? withKeys(t('layoutHistory.undoTitle'), keysOf('layoutUndo'))
                  : t('layoutHistory.nothingToUndo')
              }
              data-testid="layout-undo"
              onClick={history.onUndo}
            >
              <UndoIcon size={18} />
            </Button>
            <Button
              size="touch"
              variant="ghost"
              className={styles.iconButton}
              disabled={!history.canRedo}
              aria-label={t('layoutHistory.redo')}
              title={
                history.canRedo
                  ? withKeys(t('layoutHistory.redoTitle'), keysOf('layoutRedo'))
                  : t('layoutHistory.nothingToRedo')
              }
              data-testid="layout-redo"
              onClick={history.onRedo}
            >
              <RedoIcon size={18} />
            </Button>
          </div>
        ) : null}

        {locked ? null : (
          <MenuButton label={t('topBar.addPanel')} icon={<PlusIcon />} testId="add-panel-menu">
            {groupPanels(panels).map((group) => (
              <Menu.Group key={group.id} aria-label={t(PANEL_GROUPS[group.id].labelKey)}>
                <Menu.Label className={menu.label}>{t(PANEL_GROUPS[group.id].labelKey)}</Menu.Label>
                {group.panels.map((definition) => {
                  const Icon = definition.icon;
                  return (
                    <Menu.Item
                      key={definition.id}
                      className={menu.item}
                      onSelect={() => props.onAddPanel(definition)}
                    >
                      <Icon />
                      <span className={menu.itemText}>
                        {t(definition.titleKey)}
                        {definition.descriptionKey ? (
                          <span className={menu.itemHint}>{t(definition.descriptionKey)}</span>
                        ) : null}
                      </span>
                    </Menu.Item>
                  );
                })}
              </Menu.Group>
            ))}
          </MenuButton>
        )}

        {locked ? null : (
          <MenuButton
            label={t('topBar.layout')}
            icon={<LayoutIcon />}
            marked={props.sharedLayouts?.modified === true}
            markedLabel={t('layout.shared.menuModified')}
            onOpenChange={(open) => open && props.sharedLayouts?.onOpen()}
          >
            {props.sharedLayouts ? <SharedLayoutItems shared={props.sharedLayouts} /> : null}
            {can('layout.edit') ? (
              <Menu.Item className={menu.item} onSelect={props.onSaveLayoutAs}>
                {t('layout.saveAs')}
              </Menu.Item>
            ) : null}
            <Menu.Item className={menu.item} onSelect={props.onResetLayout}>
              {t('layout.resetToRole')}
            </Menu.Item>
            {props.layoutNames.length > 0 ? (
              <>
                <Menu.Separator className={menu.separator} />
                <Menu.Label className={menu.label}>{t('layout.saved')}</Menu.Label>
                {props.layoutNames.map((name) => (
                  <Menu.Item
                    key={name}
                    className={menu.item}
                    onSelect={() => props.onSwitchLayout(name)}
                  >
                    {name}
                  </Menu.Item>
                ))}
                <Menu.Separator className={menu.separator} />
                {props.onRenameLayout ? (
                  <Menu.Sub>
                    <Menu.SubTrigger className={menu.item}>{t('layout.rename')} ›</Menu.SubTrigger>
                    <Menu.Portal>
                      <Menu.SubContent className={menu.content} sideOffset={4}>
                        {props.layoutNames.map((name) => (
                          <Menu.Item
                            key={name}
                            className={menu.item}
                            onSelect={() => props.onRenameLayout?.(name)}
                          >
                            {name}
                          </Menu.Item>
                        ))}
                      </Menu.SubContent>
                    </Menu.Portal>
                  </Menu.Sub>
                ) : null}
                <Menu.Sub>
                  <Menu.SubTrigger className={menu.item}>{t('layout.delete')} ›</Menu.SubTrigger>
                  <Menu.Portal>
                    <Menu.SubContent className={menu.content} sideOffset={4}>
                      {props.layoutNames.map((name) => (
                        <Menu.Item
                          key={name}
                          className={menu.item}
                          onSelect={() => props.onDeleteLayout(name)}
                        >
                          {name}
                        </Menu.Item>
                      ))}
                    </Menu.SubContent>
                  </Menu.Portal>
                </Menu.Sub>
              </>
            ) : null}
            {props.onPublishLayout ? (
              <>
                <Menu.Separator className={menu.separator} />
                <Menu.Item
                  className={menu.item}
                  onSelect={() => props.onPublishLayout?.('publish')}
                >
                  {t('layout.publish')}
                </Menu.Item>
                <Menu.Item
                  className={menu.item}
                  onSelect={() => props.onPublishLayout?.('unpublish')}
                >
                  {t('layout.unpublish')}
                </Menu.Item>
              </>
            ) : null}
            {props.onEnablePlacement ? (
              <>
                <Menu.Separator className={menu.separator} />
                <Menu.Item className={menu.item} onSelect={props.onEnablePlacement}>
                  <span className={menu.itemText}>
                    {t('layout.enablePlacement')}
                    <span className={menu.itemHint}>{t('layout.enablePlacementHint')}</span>
                  </span>
                </Menu.Item>
              </>
            ) : null}
          </MenuButton>
        )}

        <MenuButton label={me.actor.displayName} icon={<UserIcon />}>
          <Menu.Label className={menu.label}>
            {me.actor.displayName} · {roleLabel}
          </Menu.Label>
          {me.user ? (
            <Menu.Item className={menu.item} onSelect={() => setCredentialOpen(true)}>
              <UserIcon />
              {t('changeCredential.open')}
            </Menu.Item>
          ) : null}
          {can('integrations.manage') ? (
            <Menu.Item className={menu.item} onSelect={() => setConnectOpen(true)}>
              <SparkleIcon />
              {t('connectAi.open')}
            </Menu.Item>
          ) : null}
          {languages.length > 1 ? (
            <>
              <Menu.Separator className={menu.separator} />
              <Menu.Label className={menu.label}>{t('language.menu')}</Menu.Label>
              <Menu.RadioGroup value={language} onValueChange={(code) => void changeLanguage(code)}>
                {languages.map((code) => (
                  <Menu.RadioItem key={code} value={code} className={menu.item}>
                    <span className={menu.check}>
                      <Menu.ItemIndicator>✓</Menu.ItemIndicator>
                    </span>
                    {languageName(code)}
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </>
          ) : null}
          <Menu.Separator className={menu.separator} />
          <Menu.Item
            className={menu.item}
            onSelect={() => (props.onLogout ? props.onLogout() : void auth.logout())}
          >
            <LogoutIcon />
            {t('topBar.logout')}
          </Menu.Item>
        </MenuButton>
      </div>
      <ChangeCredentialDialog open={credentialOpen} onOpenChange={setCredentialOpen} />
      <SetupGuide
        open={guideOpen}
        onClose={() => {
          setupGuideState.clear();
          setGuideOpen(false);
        }}
      />
      <ConnectAiDialog open={connectOpen} onOpenChange={setConnectOpen} />
      <PhoneRemoteDialog open={remoteOpen} onOpenChange={setRemoteOpen} />
      <AboutDialog open={aboutOpen} onOpenChange={setAboutOpen} />
      <FileMenuDialogs dialog={fileDialog} onClose={() => setFileDialog(null)} />
    </header>
  );
}
