import { DockviewReact, themeDark } from 'dockview-react';
import type { DockviewApi, DockviewGroupPanel, DockviewReadyEvent } from 'dockview-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../api/session.js';
import { MOVED_PANEL_IDS } from '../settings/registry.js';
import { availablePanels, PANELS } from '../panels/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { useToast } from '../ui/toast.js';
import type { PanelPlacement } from './default-layouts.js';
import {
  applyLayoutSpec,
  captureSnapshot,
  captureSnapshotNow,
  closeForbiddenPanels,
  dropMovedPanels,
  ensureMainPanel,
  LEGACY_CUELIST_PANEL_IDS,
  openPanel,
  restoreSnapshot,
  syncBareCuelists,
} from './layout-manager.js';
import type { LayoutSnapshot } from './layout-store.js';
import type { PageLayouts } from './page-layouts.js';
import {
  GroupActions,
  LayoutLockContext,
  MainPanelContext,
  PanelTab,
  buildMovedPanelComponents,
  buildPanelComponents,
} from './panel-host.js';
import type { PageDefinition, PageId } from './pages.js';
import { groupPanels, PANEL_GROUPS } from './panel-groups.js';
import { applyTheme } from './theme.js';
import type { Theme } from './theme.js';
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
/** Layout events that follow a restore (sizes settling) are not changes the user made. */
const RESTORE_SETTLE_MS = 300;

function Watermark() {
  const { t } = useTranslation();
  return <div className={styles.empty}>{t('workspace.empty')}</div>;
}

/** What the workspace can do to one page's dockview. */
export interface PageDockHandle {
  readonly page: PageId;
  api(): DockviewApi | null;
  /** Capture the layout on screen now (tagged with the page). */
  capture(): Promise<LayoutSnapshot | null>;
  /** Put a snapshot on this page (a named layout). */
  restore(snapshot: LayoutSnapshot): Promise<void>;
  /** Back to the page's default: the published layout of the role, else the built-in one. */
  reset(): Promise<void>;
  undo(): Promise<void>;
  redo(): Promise<void>;
}

export interface PageDockState {
  /** The saved layout is loaded: panels can be added, undo and redo work. */
  ready: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

export interface PageDockProps {
  page: PageDefinition;
  /** The page being shown. The others stay mounted (state, scroll and selection survive) but hidden. */
  active: boolean;
  /** The layout is an administrator's: no edits, nothing is saved. */
  locked: boolean;
  layouts: PageLayouts;
  /** The built-in layout of this page, already filtered by what the user may use. */
  defaultSpec: () => PanelPlacement[];
  theme: Theme;
  onHandle: (page: PageId, handle: PageDockHandle | null) => void;
  onState: (page: PageId, state: PageDockState) => void;
}

/**
 * One page of the workspace: its own dockview, its own saved layout and its own undo history.
 *
 * The page opens with the user's saved layout of this page (else the published one, else the
 * built-in default), makes sure the main panel is there and the Cuelists header rule holds, then
 * saves later changes through `layouts`. A page is mounted the first time it is shown and then
 * stays mounted, hidden with `display: none` while another page is shown: dockview 8.9 ignores a
 * hidden container instead of collapsing the grid, so sizes, scroll positions and selections are
 * all still there when the user comes back.
 */
export function PageDock(props: PageDockProps) {
  const { page, active, locked, layouts, defaultSpec, theme, onHandle, onState } = props;
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const canRef = useRef(can);
  canRef.current = can;
  const tRef = useRef(t);
  tRef.current = t;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const defaultSpecRef = useRef(defaultSpec);
  defaultSpecRef.current = defaultSpec;

  const [api, setApi] = useState<DockviewApi | null>(null);
  const [ready, setReady] = useState(false);
  const apiRef = useRef<DockviewApi | null>(null);
  apiRef.current = api;
  // True while a layout is being put on screen: its events are not changes the user made.
  const restoringRef = useRef(true);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const history = useLayoutHistory(api, ready && !locked, {
    onError: () => toast.push({ kind: 'error', message: tRef.current('layoutHistory.failed') }),
  });
  const historyRef = useRef(history);
  historyRef.current = history;

  const titleOf = useCallback(
    (definition: PanelDefinition) => tRef.current(definition.titleKey),
    [],
  );

  const settledNow = useCallback(() => {
    clearTimeout(settleTimer.current);
    settleTimer.current = undefined;
    restoringRef.current = false;
  }, []);

  /** After any layout was put on screen: drop what is not allowed, keep the page's rules. */
  const finishLoad = useCallback(
    (dockview: DockviewApi) => {
      if (dropMovedPanels(dockview) > 0) {
        toast.push({ kind: 'info', message: tRef.current('workspace.movedPanels') });
      }
      closeForbiddenPanels(dockview, (permission) => canRef.current(permission));
      ensureMainPanel(dockview, page.mainPanel, titleOf, (permission) =>
        canRef.current(permission),
      );
      syncBareCuelists(dockview, page.bareCuelists);
    },
    [page.mainPanel, page.bareCuelists, titleOf, toast],
  );

  const settle = useCallback(() => {
    clearTimeout(settleTimer.current);
    settleTimer.current = setTimeout(settledNow, RESTORE_SETTLE_MS);
  }, [settledNow]);

  /** The built-in layout, with the page's rules applied. */
  const applyDefault = useCallback(
    (dockview: DockviewApi) => {
      applyLayoutSpec(dockview, defaultSpecRef.current(), titleOf);
      finishLoad(dockview);
    },
    [titleOf, finishLoad],
  );

  // Put this page's layout on screen once dockview is ready, then keep saving changes.
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** A change that was not handed over yet (the timer runs, or the capture does). */
    let changed = false;
    /** Counts the changes: one made during a capture is not in it, and still waits. */
    let revision = 0;
    let guard: ReturnType<typeof setTimeout> | undefined;

    const save = () => {
      // A locked layout is the administrator's: never overwrite it with local changes.
      if (lockedRef.current) return;
      const captured = revision;
      void captureSnapshot(api).then((snapshot) => {
        if (captured === revision) changed = false;
        if (!cancelled && !restoringRef.current) return layouts.record(page.id, snapshot);
      });
    };
    const schedule = () => {
      if (restoringRef.current) return;
      changed = true;
      revision++;
      clearTimeout(timer);
      timer = setTimeout(save, CAPTURE_DELAY_MS);
    };
    // While a new layout settles only its sizes still change. A panel that comes, goes or moves then
    // is the user's doing already, and has to be saved.
    const panelsChanged = () => {
      if (settleTimer.current !== undefined) {
        settledNow();
        schedule();
      }
      enforce();
    };
    // The page may be going away: hand over a change that is still waiting. This listener is
    // there before any pop-out opens, so it runs before dockview closes the pop-outs.
    const onLeave = () => {
      if (!changed || lockedRef.current || restoringRef.current) return;
      clearTimeout(timer);
      changed = false;
      void layouts.record(page.id, captureSnapshotNow(api));
    };
    window.addEventListener('beforeunload', onLeave);
    // Rules of the page that hold after every change. The checks wait a tick: dockview
    // empties and refills itself while it restores a layout, and the main panel must not be
    // put back in the middle of that.
    const enforce = () => {
      clearTimeout(guard);
      guard = setTimeout(() => {
        if (cancelled || restoringRef.current) return;
        const added = ensureMainPanel(api, page.mainPanel, titleOf, (permission) =>
          canRef.current(permission),
        );
        const flipped = syncBareCuelists(api, page.bareCuelists);
        if (added || flipped > 0) schedule();
      }, 0);
    };

    void (async () => {
      const snapshot = layouts.snapshotFor(page.id, lockedRef.current);
      try {
        if (!snapshot) throw new Error('no saved layout');
        await restoreSnapshot(api, snapshot);
        finishLoad(api);
        if (api.panels.length === 0) throw new Error('empty layout');
      } catch {
        applyDefault(api);
      }
      if (cancelled) return;
      settle();
      setReady(true);
    })();

    const subscriptions = [
      api.onDidLayoutChange(() => {
        schedule();
        enforce();
      }),
      api.onDidAddPanel(panelsChanged),
      api.onDidRemovePanel(panelsChanged),
      api.onDidMovePanel(panelsChanged),
      api.onDidPopoutGroupPositionChange(schedule),
      api.onDidPopoutGroupSizeChange(schedule),
      api.onDidAddPopoutGroup((popout) => applyTheme(popout.window.document, themeRef.current)),
      api.onDidOpenPopoutWindowFail(() =>
        toast.push({ kind: 'warning', message: tRef.current('workspace.popoutBlocked') }),
      ),
    ];
    return () => {
      cancelled = true;
      window.removeEventListener('beforeunload', onLeave);
      clearTimeout(timer);
      clearTimeout(guard);
      clearTimeout(settleTimer.current);
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [api, layouts, page, titleOf, toast, finishLoad, applyDefault, settle, settledNow]);

  // What the workspace can do to this page.
  useEffect(() => {
    const handle: PageDockHandle = {
      page: page.id,
      api: () => apiRef.current,
      capture: async () => {
        const dockview = apiRef.current;
        return dockview ? captureSnapshot(dockview, page.id) : null;
      },
      restore: async (snapshot) => {
        const dockview = apiRef.current;
        if (!dockview) return;
        await restoreSnapshot(dockview, snapshot);
        finishLoad(dockview);
      },
      reset: async () => {
        const dockview = apiRef.current;
        if (!dockview) return;
        clearTimeout(settleTimer.current);
        settleTimer.current = undefined;
        restoringRef.current = true;
        try {
          await layouts.clear(page.id);
          const published = layouts.publishedSnapshot(page.id);
          if (published) {
            try {
              await restoreSnapshot(dockview, published);
              finishLoad(dockview);
              if (dockview.panels.length === 0) throw new Error('empty layout');
            } catch {
              applyDefault(dockview);
            }
          } else {
            applyDefault(dockview);
          }
        } finally {
          settle();
        }
      },
      undo: () => historyRef.current.undo(),
      redo: () => historyRef.current.redo(),
    };
    onHandle(page.id, handle);
    return () => onHandle(page.id, null);
  }, [page.id, layouts, onHandle, finishLoad, applyDefault, settle]);

  useEffect(() => {
    onState(page.id, { ready, canUndo: history.canUndo, canRedo: history.canRedo });
  }, [page.id, ready, history.canUndo, history.canRedo, onState]);

  const onReady = useCallback((event: DockviewReadyEvent) => setApi(event.api), []);

  // Right-click on a group's header (its tabs or the empty space beside them): Add panel, into
  // that group. Not with a locked layout, nor on the header-less Cuelists group.
  const [headerMenu, setHeaderMenu] = useState<{
    x: number;
    y: number;
    group: DockviewGroupPanel;
    dockview: DockviewApi;
  } | null>(null);
  const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (locked || !api || !ready) return;
    const header = (event.target as Element).closest('.dv-tabs-and-actions-container');
    if (!header) return;
    const group = api.groups.find((candidate) => candidate.element.contains(header));
    if (!group || group.header.hidden) return;
    event.preventDefault();
    setHeaderMenu({ x: event.clientX, y: event.clientY, group, dockview: api });
  };
  const headerMenuItems = (dockview: DockviewApi, group: DockviewGroupPanel): ContextMenuItem[] => {
    const submenu: ContextMenuItem[] = [];
    for (const section of groupPanels(availablePanels(can))) {
      section.panels.forEach((definition, index) => {
        submenu.push({
          id: definition.id,
          label: t(definition.titleKey),
          title: t(PANEL_GROUPS[section.id].labelKey),
          separatorBefore: index === 0 && submenu.length > 0,
          onSelect: () => openPanel(dockview, definition, t(definition.titleKey), group),
        });
      });
    }
    return [{ id: 'addPanel', label: t('workspace.addPanelHere'), submenu }];
  };

  return (
    <div
      className={styles.pageDock}
      data-testid={`page-${page.id}`}
      data-page={page.id}
      data-active={active}
      hidden={!active}
      onContextMenu={onContextMenu}
    >
      <MainPanelContext.Provider value={locked ? null : page.mainPanel}>
        <LayoutLockContext.Provider value={locked}>
          <DockviewReact
            components={COMPONENTS}
            defaultTabComponent={PanelTab}
            rightHeaderActionsComponent={GroupActions}
            watermarkComponent={Watermark}
            theme={themeDark}
            disableDnd={locked}
            disableFloatingGroups={locked}
            onReady={onReady}
          />
        </LayoutLockContext.Provider>
      </MainPanelContext.Provider>
      {headerMenu ? (
        <ContextMenu
          x={headerMenu.x}
          y={headerMenu.y}
          label={t('workspace.headerMenu')}
          items={headerMenuItems(headerMenu.dockview, headerMenu.group)}
          onClose={() => setHeaderMenu(null)}
        />
      ) : null}
    </div>
  );
}
