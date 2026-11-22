import { DockviewReact, themeDark } from 'dockview-react';
import type { DockviewApi, DockviewReadyEvent } from 'dockview-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Role } from '@beacon/core';
import { LiveSync } from '../api/live-sync.js';
import { useAuth, useCan, useLayoutLocked, useMe } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { SelectionSyncHost } from '../state/selection-sync.js';
import { GlobalShortcuts, shortcutFor } from '../state/shortcuts.js';
import { useShortcutBindings } from '../state/shortcut-registry.js';
import { PanelOpenerContext } from '../panels/open-panel.js';
import { MOVED_PANEL_IDS, getSection } from '../settings/registry.js';
import { SettingsHost, useOpenSettings } from '../settings/settings-host.js';
import { getPanel, PANELS } from '../panels/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import { ConfirmDialog, PromptDialog } from '../ui/dialog.js';
import { ShortcutsDialog } from './shortcuts-dialog.js';
import { useToast } from '../ui/toast.js';
import { layoutForRole, resolveLayoutSpec } from './default-layouts.js';
import {
  applyLayoutSpec,
  captureSnapshot,
  LEGACY_CUELIST_PANEL_IDS,
  closeForbiddenPanels,
  dropMovedPanels,
  openPanel,
  restoreSnapshot,
} from './layout-manager.js';
import { LocalStorageLayoutStore } from './layout-store.js';
import type {
  LayoutSaveState,
  LayoutStore,
  PublishedDefaults,
  StoredLayouts,
} from './layout-store.js';
import { PublishLayoutDialog } from './publish-layout-dialog.js';
import { ServerLayoutStore, pickStartupLayout } from './server-layout-store.js';
import {
  GroupActions,
  LayoutLockContext,
  PanelTab,
  ScreenAccessContext,
  buildMovedPanelComponents,
  buildPanelComponents,
} from './panel-host.js';
import {
  getScreens,
  supportsWindowManagement,
  windowManagementGranted,
} from './popout-placement.js';
import { StatusBar } from './status-bar.js';
import { applyTheme, useTheme } from './theme.js';
import { TopBar } from './top-bar.js';
import { useLayoutHistory } from './use-layout-history.js';
import styles from './workspace.module.css';

const COMPONENTS = {
  ...buildMovedPanelComponents(MOVED_PANEL_IDS),
  // Saved layouts may still hold the old Cue Sheet and Cuelists panels; they are replaced by the
  // Cuelists tab panel as the layout loads (`migrateCuelistPanels`), so these draw nothing.
  ...buildMovedPanelComponents(LEGACY_CUELIST_PANEL_IDS),
  ...buildPanelComponents(PANELS),
};
/** How long the layout must be still before it is captured and handed to the store. */
const CAPTURE_DELAY_MS = 500;

/** `window.localStorage`, or `null` when the browser blocks it. */
function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function Watermark() {
  const { t } = useTranslation();
  return <div className={styles.empty}>{t('workspace.empty')}</div>;
}

export interface WorkspaceProps {
  /** Where layouts are saved; defaults to the server (the browser's localStorage without an account). */
  layoutStore?: LayoutStore;
}

/** The signed-in app: top bar, dockview workspace, status bar, and the Settings window. */
export function Workspace(props: WorkspaceProps) {
  return (
    <SettingsHost>
      <WorkspaceShell {...props} />
    </SettingsHost>
  );
}

function WorkspaceShell({ layoutStore: provided }: WorkspaceProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const openSettings = useOpenSettings();
  const me = useMe();
  const can = useCan();
  const auth = useAuth();
  const { client } = auth;
  const hasAccount = me.user !== null;
  const store = useMemo<LayoutStore>(
    () =>
      provided ??
      (hasAccount
        ? new ServerLayoutStore({
            client,
            legacy: new LocalStorageLayoutStore(),
            migrationMarks: browserStorage(),
          })
        : new LocalStorageLayoutStore()),
    [provided, client, hasAccount],
  );
  useEffect(() => () => store.dispose?.(), [store]);
  const userKey = me.user?.id ?? me.actor.id;

  const [api, setApi] = useState<DockviewApi | null>(null);
  const [layoutNames, setLayoutNames] = useState<string[]>([]);
  const [savingAs, setSavingAs] = useState(false);
  const [placementOffer, setPlacementOffer] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [screenPrompt, setScreenPrompt] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [publishing, setPublishing] = useState<'publish' | 'unpublish' | null>(null);
  const [defaults, setDefaults] = useState<PublishedDefaults>({});
  const [publishBusy, setPublishBusy] = useState(false);
  const [saveState, setSaveState] = useState<LayoutSaveState>('idle');
  const [layoutReady, setLayoutReady] = useState(false);
  const layoutLocked = useLayoutLocked();
  const lockedRef = useRef(layoutLocked);
  lockedRef.current = layoutLocked;
  useEffect(() => {
    store.setLocked?.(layoutLocked);
  }, [store, layoutLocked]);
  useEffect(() => store.onSaveState?.(setSaveState), [store]);

  // Undo/redo of the panel arrangement: only while the layout can change at all.
  const layoutHistory = useLayoutHistory(api, layoutReady && !layoutLocked, {
    onError: () => toast.push({ kind: 'error', message: tRef.current('layoutHistory.failed') }),
  });
  const layoutHistoryRef = useRef(layoutHistory);
  layoutHistoryRef.current = layoutHistory;
  const bindings = useShortcutBindings(me.actor.id);
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  // Ctrl+Alt+Z / Ctrl+Alt+Shift+Z (rebindable). Plain Ctrl+Z stays with the show data.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (lockedRef.current) return;
      const action = shortcutFor(event, bindingsRef.current, 'workspace');
      if (!action) return;
      event.preventDefault();
      const history = layoutHistoryRef.current;
      if (action === 'layoutUndo' && history.canUndo) void history.undo();
      else if (action === 'layoutRedo' && history.canRedo) void history.redo();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const popoutDocuments = useCallback(
    () => (api ? api.getPopouts().map((popout) => popout.window.document) : []),
    [api],
  );
  const [theme, setTheme] = useTheme(popoutDocuments);
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const canRef = useRef(can);
  canRef.current = can;
  const tRef = useRef(t);
  tRef.current = t;
  const reportError = useCallback(
    (error: unknown) => toast.push({ kind: 'error', message: errorMessage(tRef.current, error) }),
    [toast],
  );

  const titleOf = useCallback(
    (definition: PanelDefinition) => tRef.current(definition.titleKey),
    [],
  );

  /** Remove panels that moved to the Settings window from the layout just loaded; say so once. */
  const dropMoved = useCallback(
    (dockview: DockviewApi) => {
      if (dropMovedPanels(dockview) > 0) {
        toast.push({ kind: 'info', message: tRef.current('workspace.movedPanels') });
      }
    },
    [toast],
  );

  const roleDefault = useCallback(() => {
    return resolveLayoutSpec(layoutForRole(me.actor.role), getPanel, (permission) =>
      canRef.current(permission),
    );
  }, [me.actor.role]);

  const refreshNames = useCallback(async () => {
    const stored = await store.load(userKey);
    setLayoutNames(Object.keys(stored.named).sort((a, b) => a.localeCompare(b)));
  }, [store, userKey]);

  // Open the user's layout (their working layout, else the role's published default, else the
  // built-in one) once dockview is ready, then keep saving changes.
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Restoring a layout fires layout events: they are not changes the user made.
    let restoring = true;

    const save = () => {
      // A locked layout is the administrator's: never overwrite it with local changes.
      if (lockedRef.current) return;
      void captureSnapshot(api).then((snapshot) => {
        if (!cancelled && !restoring) return store.saveCurrent(userKey, snapshot);
      });
    };
    const schedule = () => {
      if (restoring) return;
      clearTimeout(timer);
      timer = setTimeout(save, CAPTURE_DELAY_MS);
    };

    void (async () => {
      let stored: StoredLayouts | null = null;
      try {
        stored = await store.load(userKey);
      } catch (error) {
        if (!cancelled) reportError(error);
      }
      if (cancelled) return;
      if (stored) {
        setLayoutNames(Object.keys(stored.named).sort((a, b) => a.localeCompare(b)));
      }
      try {
        const choice = stored ? pickStartupLayout(stored, lockedRef.current) : null;
        if (!choice) throw new Error('no saved layout');
        await restoreSnapshot(api, choice.snapshot);
        dropMoved(api);
        closeForbiddenPanels(api, (permission) => canRef.current(permission));
        if (api.panels.length === 0) throw new Error('empty layout');
      } catch {
        applyLayoutSpec(api, roleDefault(), titleOf);
      }
      if (cancelled) return;
      // What is on screen now is what is saved (or the built-in default): save later changes.
      store.adopt?.(await captureSnapshot(api));
      restoring = false;
      setLayoutReady(true);
    })();

    const subscriptions = [
      api.onDidLayoutChange(schedule),
      api.onDidPopoutGroupPositionChange(schedule),
      api.onDidPopoutGroupSizeChange(schedule),
      api.onDidAddPopoutGroup((popout) => applyTheme(popout.window.document, themeRef.current)),
      api.onDidOpenPopoutWindowFail(() =>
        toast.push({ kind: 'warning', message: tRef.current('workspace.popoutBlocked') }),
      ),
    ];
    // Leaving the page (or going to another tab) writes a pending change now.
    const onHide = () => {
      if (document.visibilityState === 'hidden') void store.flush?.();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onHide);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onHide);
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [api, store, userKey, roleDefault, titleOf, toast, reportError, dropMoved]);

  // Offer multi-monitor placement where the browser supports it and has not been allowed yet.
  useEffect(() => {
    let alive = true;
    void windowManagementGranted().then((granted) => {
      if (alive) setPlacementOffer(supportsWindowManagement() && !granted);
    });
    return () => {
      alive = false;
    };
  }, []);

  const onReady = useCallback((event: DockviewReadyEvent) => setApi(event.api), []);

  const withApi = (action: (api: DockviewApi) => Promise<void> | void) => {
    if (api) void Promise.resolve(action(api));
  };

  /** Open (or focus) a panel by registry id: toast actions, the top bar and cue banners use it. */
  const openPanelById = useCallback(
    (panelId: string) => {
      // A screen that moved to the Settings window (a toast or banner still names its panel id).
      if (getSection(panelId)) {
        openSettings(panelId);
        return;
      }
      const definition = getPanel(panelId);
      if (!api || !definition || !canRef.current(definition.permission)) return;
      openPanel(api, definition, titleOf(definition));
    },
    [api, titleOf, openSettings],
  );

  const saveLayoutAs = (name: string) =>
    withApi(async (dockview) => {
      try {
        await store.saveNamed(userKey, name, await captureSnapshot(dockview));
        await refreshNames();
        setSavingAs(false);
        toast.push({ kind: 'success', message: t('layout.savedAs', { name }) });
      } catch (error) {
        reportError(error);
      }
    });

  const switchLayout = (name: string) =>
    withApi(async (dockview) => {
      try {
        const stored = await store.load(userKey);
        const snapshot = stored.named[name];
        if (!snapshot) return;
        await restoreSnapshot(dockview, snapshot);
        dropMoved(dockview);
        closeForbiddenPanels(dockview, (permission) => can(permission));
      } catch {
        toast.push({ kind: 'error', message: t('layout.restoreFailed', { name }) });
      }
    });

  const renameLayout = (to: string) =>
    withApi(async () => {
      const from = renaming;
      setRenaming(null);
      if (!from || from === to) return;
      try {
        await store.renameNamed(userKey, from, to);
        await refreshNames();
      } catch (error) {
        reportError(error);
      }
    });

  const deleteLayout = (name: string) =>
    withApi(async () => {
      try {
        await store.deleteNamed(userKey, name);
        await refreshNames();
      } catch (error) {
        reportError(error);
      }
    });

  const resetLayout = () =>
    withApi(async (dockview) => {
      try {
        await store.clearCurrent(userKey);
        const stored = await store.load(userKey);
        if (stored.roleDefault) {
          try {
            await restoreSnapshot(dockview, stored.roleDefault);
            dropMoved(dockview);
            closeForbiddenPanels(dockview, (permission) => can(permission));
          } catch {
            applyLayoutSpec(dockview, roleDefault(), titleOf);
          }
        } else {
          applyLayoutSpec(dockview, roleDefault(), titleOf);
        }
        toast.push({ kind: 'info', message: t('layout.resetDone') });
      } catch (error) {
        reportError(error);
      }
    });

  const openPublish = (mode: 'publish' | 'unpublish') => {
    setPublishing(mode);
    void store.publishedDefaults?.().then(setDefaults, reportError);
  };

  const confirmPublish = (role: Role) =>
    withApi(async (dockview) => {
      const mode = publishing;
      if (!mode) return;
      setPublishBusy(true);
      try {
        if (mode === 'publish') {
          await store.publish?.(
            role,
            await captureSnapshot(dockview),
            t('layout.defaultName', { role: t(`roles.${role}`) }),
          );
          toast.push({
            kind: 'success',
            message: t('layout.published', { role: t(`roles.${role}`) }),
          });
        } else {
          await store.unpublish?.(role);
          toast.push({
            kind: 'success',
            message: t('layout.unpublished', { role: t(`roles.${role}`) }),
          });
        }
        setPublishing(null);
      } catch (error) {
        reportError(error);
      } finally {
        setPublishBusy(false);
      }
    });

  const logout = async () => {
    await Promise.resolve(store.flush?.()).catch(() => undefined);
    await auth.logout();
  };

  const enablePlacement = () => {
    setScreenPrompt(false);
    void getScreens(true).then((screens) => {
      setPlacementOffer(screens === null);
      toast.push({
        kind: screens ? 'success' : 'warning',
        message: screens ? t('layout.placementEnabled') : t('layout.placementDenied'),
      });
    });
  };

  return (
    <PanelOpenerContext.Provider value={openPanelById}>
      <div className={styles.shell}>
        <a className="skip-link" href="#workspace-main">
          {t('workspace.skipToWorkspace')}
        </a>
        <LiveSync />
        <SelectionSyncHost />
        <GlobalShortcuts />
        <TopBar
          theme={theme}
          onThemeChange={setTheme}
          onAddPanel={(definition) =>
            withApi((dockview) => openPanel(dockview, definition, titleOf(definition)))
          }
          layoutNames={layoutNames}
          onSaveLayoutAs={() => setSavingAs(true)}
          onSwitchLayout={switchLayout}
          onRenameLayout={setRenaming}
          onDeleteLayout={deleteLayout}
          onResetLayout={resetLayout}
          onPublishLayout={store.publish && can('layout.publish') ? openPublish : null}
          onLogout={() => void logout()}
          onEnablePlacement={placementOffer ? () => setScreenPrompt(true) : null}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          layoutLocked={layoutLocked}
          layoutReady={layoutReady}
          layoutHistory={{
            canUndo: layoutHistory.canUndo,
            canRedo: layoutHistory.canRedo,
            onUndo: () => void layoutHistory.undo(),
            onRedo: () => void layoutHistory.redo(),
          }}
        />
        <main id="workspace-main" className={styles.dockArea} tabIndex={-1}>
          <LayoutLockContext.Provider value={layoutLocked}>
            <ScreenAccessContext.Provider value={() => setScreenPrompt(true)}>
              <DockviewReact
                components={COMPONENTS}
                defaultTabComponent={PanelTab}
                rightHeaderActionsComponent={GroupActions}
                watermarkComponent={Watermark}
                theme={themeDark}
                disableDnd={layoutLocked}
                disableFloatingGroups={layoutLocked}
                onReady={onReady}
              />
            </ScreenAccessContext.Provider>
          </LayoutLockContext.Provider>
        </main>
        <StatusBar layoutSaveState={saveState} />
        <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        <ConfirmDialog
          open={screenPrompt}
          onOpenChange={setScreenPrompt}
          title={t('layout.allowScreensTitle')}
          message={t('layout.allowScreensMessage')}
          confirmLabel={t('layout.allowScreensConfirm')}
          onConfirm={enablePlacement}
        />
        <PromptDialog
          open={renaming !== null}
          onOpenChange={(open) => !open && setRenaming(null)}
          title={t('layout.renameTitle')}
          label={t('layout.name')}
          initialValue={renaming ?? ''}
          confirmLabel={t('layout.rename')}
          onSubmit={renameLayout}
        />
        <PublishLayoutDialog
          open={publishing !== null}
          onOpenChange={(open) => !open && setPublishing(null)}
          mode={publishing ?? 'publish'}
          defaults={defaults}
          busy={publishBusy}
          onConfirm={confirmPublish}
        />
        <PromptDialog
          open={savingAs}
          onOpenChange={setSavingAs}
          title={t('layout.saveAsTitle')}
          label={t('layout.name')}
          confirmLabel={t('layout.save')}
          onSubmit={saveLayoutAs}
        />
      </div>
    </PanelOpenerContext.Provider>
  );
}
