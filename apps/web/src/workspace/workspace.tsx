import type { DockviewApi } from 'dockview-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { Role } from '@beacon/core';
import { LiveSync } from '../api/live-sync.js';
import { useAuth, useCan, useLayoutLocked, useMe } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { SelectionSyncHost } from '../state/selection-sync.js';
import { GlobalShortcuts, shortcutFor } from '../state/shortcuts.js';
import { bindingParts, useShortcutBindings } from '../state/shortcut-registry.js';
import { PanelOpenerContext } from '../panels/open-panel.js';
import { pageRequests } from './page-request.js';
import { getSection } from '../settings/registry.js';
import { SettingsHost, useOpenSettings } from '../settings/settings-host.js';
import { getPanel } from '../panels/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import { ConfirmDialog, PromptDialog } from '../ui/dialog.js';
import { ShortcutsDialog } from './shortcuts-dialog.js';
import { useToast } from '../ui/toast.js';
import { layoutForPage, resolveLayoutSpec } from './default-layouts.js';
import type { PanelPlacement } from './default-layouts.js';
import { openPanel } from './layout-manager.js';
import { LocalStorageLayoutStore, snapshotPage } from './layout-store.js';
import type {
  LayoutSaveState,
  LayoutSnapshot,
  LayoutStore,
  PublishedDefaults,
} from './layout-store.js';
import { PageDock } from './page-dock.js';
import type { PageDockHandle, PageDockState } from './page-dock.js';
import { PageLayouts } from './page-layouts.js';
import { PageStore } from './page-store.js';
import { PAGES, getPage, visiblePages } from './pages.js';
import type { PageDefinition, PageId } from './pages.js';
import { PublishLayoutDialog } from './publish-layout-dialog.js';
import { ServerLayoutStore } from './server-layout-store.js';
import { ScreenAccessContext } from './panel-host.js';
import {
  getScreens,
  supportsWindowManagement,
  windowManagementGranted,
} from './popout-placement.js';
import { StatusBar } from './status-bar.js';
import { useTheme } from './theme.js';
import { unsavedGuards } from '../state/unsaved-guard.js';
import { AddFixturesHost } from '../panels/add-fixtures-dialog.js';
import { TopBar } from './top-bar.js';
import styles from './workspace.module.css';

/** `window.localStorage`, or `null` when the browser blocks it. */
function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export interface WorkspaceProps {
  /** Where layouts are saved; defaults to the server (the browser's localStorage without an account). */
  layoutStore?: LayoutStore;
}

/** The signed-in app: top bar, the pages (each a dockview workspace), status bar, Settings window. */
export function Workspace(props: WorkspaceProps) {
  return (
    <SettingsHost>
      <WorkspaceShell {...props} />
    </SettingsHost>
  );
}

/** Named layouts -> the page each belongs to (layouts saved before pages belong to Custom). */
function namedPagesOf(named: Record<string, LayoutSnapshot>): Record<string, PageId> {
  return Object.fromEntries(
    Object.entries(named).map(([name, snapshot]) => [name, snapshotPage(snapshot)]),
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
  // Leaving the page (or going to another tab) writes a pending layout change now.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void store.flush?.();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onHide);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onHide);
    };
  }, [store]);
  const userKey = me.user?.id ?? me.actor.id;
  const role: Role | null = me.actor.role;

  /** The layouts of every page, as loaded from the store and changed since. */
  const layouts = useMemo(() => new PageLayouts(store, userKey), [store, userKey]);
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  /** Named layouts: name -> the page they were saved from (each is offered on that page only). */
  const [namedPages, setNamedPages] = useState<Record<string, PageId>>({});
  const [savingAs, setSavingAs] = useState(false);
  const [placementOffer, setPlacementOffer] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [screenPrompt, setScreenPrompt] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [publishing, setPublishing] = useState<'publish' | 'unpublish' | null>(null);
  const [defaults, setDefaults] = useState<PublishedDefaults>({});
  const [publishBusy, setPublishBusy] = useState(false);
  const [saveState, setSaveState] = useState<LayoutSaveState>('idle');
  const layoutLocked = useLayoutLocked();
  const lockedRef = useRef(layoutLocked);
  lockedRef.current = layoutLocked;
  useEffect(() => {
    store.setLocked?.(layoutLocked);
  }, [store, layoutLocked]);
  useEffect(() => store.onSaveState?.(setSaveState), [store]);

  const bindings = useShortcutBindings(me.actor.id);
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const canRef = useRef(can);
  canRef.current = can;
  const tRef = useRef(t);
  tRef.current = t;
  const reportError = useCallback(
    (error: unknown) => toast.push({ kind: 'error', message: errorMessage(tRef.current, error) }),
    [toast],
  );

  // ---- pages -----------------------------------------------------------------------------

  const [visited, setVisited] = useState<readonly PageId[]>([]);
  const handles = useRef(new Map<PageId, PageDockHandle>());
  const [states, setStates] = useState<Partial<Record<PageId, PageDockState>>>({});
  const statesRef = useRef(states);
  statesRef.current = states;

  const onHandle = useCallback((id: PageId, handle: PageDockHandle | null) => {
    if (handle) handles.current.set(id, handle);
    else handles.current.delete(id);
  }, []);
  const onState = useCallback((id: PageId, next: PageDockState) => {
    setStates((current) => {
      const old = current[id];
      if (
        old &&
        old.ready === next.ready &&
        old.canUndo === next.canUndo &&
        old.canRedo === next.canRedo
      ) {
        return current;
      }
      return { ...current, [id]: next };
    });
  }, []);

  /**
   * The pages this user sees. A page whose main panel they may not use is hidden. A user whose
   * layout an Administrator locked gets no page switcher: only the one page that was published,
   * with its layout (`PageLayouts.startPage`).
   */
  const pages = useMemo<PageDefinition[]>(
    () => {
      const visible = visiblePages(can, getPanel);
      if (!layoutLocked) return visible;
      return [
        getPage(
          layouts.startPage(
            visible.map((entry) => entry.id),
            role,
            true,
          ),
        ),
      ];
    },
    // `loaded`: the published layout that names the locked page arrives with the stored layouts.
    [can, layoutLocked, layouts, role, loaded],
  );

  const pageStore = useMemo(
    () =>
      new PageStore(
        window,
        PAGES.map((entry) => entry.id),
        'custom',
      ),
    [],
  );
  useEffect(() => () => pageStore.dispose(), [pageStore]);
  const page = useSyncExternalStore(pageStore.subscribe, pageStore.get);
  const pageRef = useRef(page);
  pageRef.current = page;
  /** A panel to bring up once its page is on show (a menu item that names one). */
  const [pendingPanel, setPendingPanel] = useState<{ page: PageId; panel: string } | null>(null);
  const selectPage = useCallback(
    (id: PageId, panel?: string) => {
      pageStore.set(id);
      setPendingPanel(panel ? { page: id, panel } : null);
    },
    [pageStore],
  );
  // The Settings window sends people to a page (Outputs, "Art-Net devices").
  useEffect(
    () => pageRequests.subscribe((request) => selectPage(request.page, request.panel)),
    [selectPage],
  );

  // Load every page's saved layout once, then decide which page opens.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const stored = await store.load(userKey);
        if (cancelled) return;
        layouts.load(stored);
        setNamedPages(namedPagesOf(stored.named));
      } catch (error) {
        if (!cancelled) reportError(error);
      }
      if (!cancelled) setLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [store, userKey, layouts, reportError]);

  useEffect(() => {
    if (!loaded) return;
    const allowed = pages.map((entry) => entry.id);
    pageStore.configure(allowed, layouts.startPage(allowed, role, layoutLocked));
    pageStore.syncHash();
    setReady(true);
  }, [loaded, pages, layouts, role, layoutLocked, pageStore]);

  // A page is mounted the first time it is shown and then kept, so it keeps its state.
  useEffect(() => {
    if (!ready) return;
    setVisited((current) => (current.includes(page) ? current : [...current, page]));
    void layouts.setActive(page);
  }, [ready, page, layouts]);
  const mounted = ready
    ? (visited.includes(page) ? visited : [...visited, page]).filter((id) =>
        pages.some((entry) => entry.id === id),
      )
    : [];

  const activeHandle = () => handles.current.get(pageRef.current);
  const activeApi = (): DockviewApi | null => activeHandle()?.api() ?? null;
  const layoutReady = states[page]?.ready === true;
  const history = states[page];

  const popoutDocuments = useCallback(
    () =>
      [...handles.current.values()].flatMap(
        (handle) =>
          handle
            .api()
            ?.getPopouts()
            .map((popout) => popout.window.document) ?? [],
      ),
    [],
  );
  const [theme, setTheme] = useTheme(popoutDocuments);

  // Leaving a page with unsaved edits (Fixture Details stages them) asks first.
  const goToPage = useCallback(
    (id: PageId, panel?: string) => {
      if (!unsavedGuards.anyDirty()) {
        selectPage(id, panel);
        return;
      }
      void unsavedGuards.confirmLeave().then((carryOn) => {
        if (carryOn) selectPage(id, panel);
      });
    },
    [selectPage],
  );

  // Ctrl+Alt+1..5 go to a page; Ctrl+Alt+Z / Ctrl+Alt+Shift+Z (rebindable) undo and redo the
  // arrangement of the page shown. Plain Ctrl+Z stays with the show data.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (lockedRef.current) return;
      const action = shortcutFor(event, bindingsRef.current, 'workspace');
      if (!action) return;
      event.preventDefault();
      const target = PAGES.find((entry) => entry.shortcut === action);
      if (target) {
        goToPage(target.id);
        return;
      }
      const handle = handles.current.get(pageRef.current);
      const state = handle ? statesRef.current[handle.page] : undefined;
      if (action === 'layoutUndo' && state?.canUndo) void handle?.undo();
      else if (action === 'layoutRedo' && state?.canRedo) void handle?.redo();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [pageStore, goToPage]);

  // ---- panels, layouts -------------------------------------------------------------------

  const titleOf = useCallback(
    (definition: PanelDefinition) => tRef.current(definition.titleKey),
    [],
  );

  const defaultSpecFor = useCallback(
    (id: PageId) => (): PanelPlacement[] =>
      resolveLayoutSpec(layoutForPage(id, role), getPanel, (permission) =>
        canRef.current(permission),
      ),
    [role],
  );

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

  /** Open (or focus) a panel by registry id on the page shown: toast actions, banners use it. */
  const openPanelById = useCallback(
    (panelId: string) => {
      // A screen that moved to the Settings window (a toast or banner still names its panel id).
      if (getSection(panelId)) {
        openSettings(panelId);
        return;
      }
      const definition = getPanel(panelId);
      const dockview = handles.current.get(pageRef.current)?.api();
      if (!dockview || !definition || !canRef.current(definition.permission)) return;
      openPanel(dockview, definition, titleOf(definition));
    },
    [openSettings, titleOf],
  );

  useEffect(() => {
    if (!pendingPanel || pendingPanel.page !== page || !states[page]?.ready) return;
    openPanelById(pendingPanel.panel);
    setPendingPanel(null);
  }, [pendingPanel, page, states, openPanelById]);

  const refreshNames = useCallback(async () => {
    const stored = await store.load(userKey);
    setNamedPages(namedPagesOf(stored.named));
  }, [store, userKey]);

  const layoutNames = useMemo(
    () =>
      Object.keys(namedPages)
        .filter((name) => namedPages[name] === page)
        .sort((a, b) => a.localeCompare(b)),
    [namedPages, page],
  );

  const saveLayoutAs = (name: string) =>
    void (async () => {
      try {
        const snapshot = await activeHandle()?.capture();
        if (!snapshot) return;
        await store.saveNamed(userKey, name, snapshot);
        await refreshNames();
        setSavingAs(false);
        toast.push({ kind: 'success', message: t('layout.savedAs', { name }) });
      } catch (error) {
        reportError(error);
      }
    })();

  const switchLayout = (name: string) =>
    void (async () => {
      try {
        const stored = await store.load(userKey);
        const snapshot = stored.named[name];
        if (!snapshot) return;
        await activeHandle()?.restore(snapshot);
      } catch {
        toast.push({ kind: 'error', message: t('layout.restoreFailed', { name }) });
      }
    })();

  const renameLayout = (to: string) =>
    void (async () => {
      const from = renaming;
      setRenaming(null);
      if (!from || from === to) return;
      try {
        await store.renameNamed(userKey, from, to);
        await refreshNames();
      } catch (error) {
        reportError(error);
      }
    })();

  const deleteLayout = (name: string) =>
    void (async () => {
      try {
        await store.deleteNamed(userKey, name);
        await refreshNames();
      } catch (error) {
        reportError(error);
      }
    })();

  /** "Reset this page to default": only the page shown; the other pages keep their layouts. */
  const resetLayout = () =>
    void (async () => {
      try {
        await activeHandle()?.reset();
        toast.push({ kind: 'info', message: t('layout.resetDone') });
      } catch (error) {
        reportError(error);
      }
    })();

  const openPublish = (mode: 'publish' | 'unpublish') => {
    setPublishing(mode);
    void store.publishedDefaults?.().then(setDefaults, reportError);
  };

  const confirmPublish = (target: Role) =>
    void (async () => {
      const mode = publishing;
      if (!mode) return;
      setPublishBusy(true);
      try {
        if (mode === 'publish') {
          // Every page that is open, captured now, over what was saved of the others.
          const live: Parameters<PageLayouts['documentWith']>[0] = {};
          for (const handle of handles.current.values()) {
            const snapshot = await handle.capture();
            if (snapshot) live[handle.page] = snapshot;
          }
          await store.publish?.(
            target,
            layouts.documentWith(live, pageRef.current),
            t('layout.defaultName', { role: t(`roles.${target}`) }),
          );
          toast.push({
            kind: 'success',
            message: t('layout.published', { role: t(`roles.${target}`) }),
          });
        } else {
          await store.unpublish?.(target);
          toast.push({
            kind: 'success',
            message: t('layout.unpublished', { role: t(`roles.${target}`) }),
          });
        }
        setPublishing(null);
      } catch (error) {
        reportError(error);
      } finally {
        setPublishBusy(false);
      }
    })();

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

  const pageKeys = (entry: PageDefinition): string => {
    const binding = bindings[entry.shortcut][0];
    return binding ? bindingParts(binding).join('+') : '';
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
        <AddFixturesHost />
        <TopBar
          theme={theme}
          onThemeChange={setTheme}
          onAddPanel={(definition) => {
            const dockview = activeApi();
            if (dockview) openPanel(dockview, definition, titleOf(definition));
          }}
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
          pages={pages}
          activePage={page}
          onSelectPage={goToPage}
          pageKeys={pageKeys}
          layoutLocked={layoutLocked}
          layoutReady={layoutReady}
          layoutHistory={{
            canUndo: history?.canUndo ?? false,
            canRedo: history?.canRedo ?? false,
            onUndo: () => void activeHandle()?.undo(),
            onRedo: () => void activeHandle()?.redo(),
          }}
        />
        <main id="workspace-main" className={styles.dockArea} tabIndex={-1}>
          <ScreenAccessContext.Provider value={() => setScreenPrompt(true)}>
            {ready ? (
              mounted.map((id) => (
                <PageDock
                  key={id}
                  page={getPage(id)}
                  active={id === page}
                  locked={layoutLocked}
                  layouts={layouts}
                  defaultSpec={defaultSpecFor(id)}
                  theme={theme}
                  onHandle={onHandle}
                  onState={onState}
                />
              ))
            ) : (
              <div className={styles.loading} role="status">
                {t('pages.loading')}
              </div>
            )}
          </ScreenAccessContext.Provider>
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
