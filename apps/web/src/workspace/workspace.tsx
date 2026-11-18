import { DockviewReact, themeDark } from 'dockview-react';
import type { DockviewApi, DockviewReadyEvent } from 'dockview-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LiveSync } from '../api/live-sync.js';
import { useCan, useLayoutLocked, useMe } from '../api/session.js';
import { SelectionSyncHost } from '../state/selection-sync.js';
import { GlobalShortcuts } from '../state/shortcuts.js';
import { getPanel, PANELS } from '../panels/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import { ConfirmDialog, PromptDialog } from '../ui/dialog.js';
import { ShortcutsDialog } from './shortcuts-dialog.js';
import { useToast } from '../ui/toast.js';
import { layoutForRole, resolveLayoutSpec } from './default-layouts.js';
import {
  applyLayoutSpec,
  captureSnapshot,
  closeForbiddenPanels,
  openPanel,
  restoreSnapshot,
} from './layout-manager.js';
import { LocalStorageLayoutStore } from './layout-store.js';
import type { LayoutStore } from './layout-store.js';
import {
  GroupActions,
  LayoutLockContext,
  PanelTab,
  ScreenAccessContext,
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
import styles from './workspace.module.css';

const COMPONENTS = buildPanelComponents(PANELS);
const AUTOSAVE_DELAY_MS = 500;

function Watermark() {
  const { t } = useTranslation();
  return <div className={styles.empty}>{t('workspace.empty')}</div>;
}

export interface WorkspaceProps {
  /** Where layouts are saved; defaults to the browser's localStorage. */
  layoutStore?: LayoutStore;
}

/** The signed-in app: top bar, dockview workspace, status bar. */
export function Workspace({ layoutStore: provided }: WorkspaceProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const me = useMe();
  const can = useCan();
  const store = useMemo(() => provided ?? new LocalStorageLayoutStore(), [provided]);
  const userKey = me.user?.id ?? me.actor.id;

  const [api, setApi] = useState<DockviewApi | null>(null);
  const [layoutNames, setLayoutNames] = useState<string[]>([]);
  const [savingAs, setSavingAs] = useState(false);
  const [placementOffer, setPlacementOffer] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [screenPrompt, setScreenPrompt] = useState(false);
  const layoutLocked = useLayoutLocked();
  const lockedRef = useRef(layoutLocked);
  lockedRef.current = layoutLocked;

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

  const titleOf = useCallback(
    (definition: PanelDefinition) => tRef.current(definition.titleKey),
    [],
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

  // Restore the user's layout (or the role default) once dockview is ready, then autosave.
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const save = () => {
      // A locked layout is the administrator's: never overwrite it with local changes.
      if (lockedRef.current) return;
      void captureSnapshot(api).then((snapshot) => {
        if (!cancelled) return store.saveCurrent(userKey, snapshot);
      });
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(save, AUTOSAVE_DELAY_MS);
    };

    void (async () => {
      const stored = await store.load(userKey);
      if (cancelled) return;
      setLayoutNames(Object.keys(stored.named).sort((a, b) => a.localeCompare(b)));
      try {
        if (!stored.current) throw new Error('no saved layout');
        await restoreSnapshot(api, stored.current);
        closeForbiddenPanels(api, (permission) => canRef.current(permission));
        if (api.panels.length === 0) throw new Error('empty layout');
      } catch {
        applyLayoutSpec(api, roleDefault(), titleOf);
      }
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
    return () => {
      cancelled = true;
      clearTimeout(timer);
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [api, store, userKey, roleDefault, titleOf, toast]);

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

  const saveLayoutAs = (name: string) =>
    withApi(async (dockview) => {
      await store.saveNamed(userKey, name, await captureSnapshot(dockview));
      await refreshNames();
      setSavingAs(false);
      toast.push({ kind: 'success', message: t('layout.savedAs', { name }) });
    });

  const switchLayout = (name: string) =>
    withApi(async (dockview) => {
      const stored = await store.load(userKey);
      const snapshot = stored.named[name];
      if (!snapshot) return;
      try {
        await restoreSnapshot(dockview, snapshot);
        closeForbiddenPanels(dockview, (permission) => can(permission));
      } catch {
        toast.push({ kind: 'error', message: t('layout.restoreFailed', { name }) });
      }
    });

  const deleteLayout = (name: string) =>
    withApi(async () => {
      await store.deleteNamed(userKey, name);
      await refreshNames();
    });

  const resetLayout = () =>
    withApi(async (dockview) => {
      await store.clearCurrent(userKey);
      applyLayoutSpec(dockview, roleDefault(), titleOf);
      toast.push({ kind: 'info', message: t('layout.resetDone') });
    });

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
        onDeleteLayout={deleteLayout}
        onResetLayout={resetLayout}
        onEnablePlacement={placementOffer ? () => setScreenPrompt(true) : null}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        layoutLocked={layoutLocked}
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
      <StatusBar />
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
        open={savingAs}
        onOpenChange={setSavingAs}
        title={t('layout.saveAsTitle')}
        label={t('layout.name')}
        confirmLabel={t('layout.save')}
        onSubmit={saveLayoutAs}
      />
    </div>
  );
}
