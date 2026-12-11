import * as Menu from '@radix-ui/react-dropdown-menu';
import { cuelistDelete, cuelistDuplicate, cuelistRelease } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useActiveCue } from '../api/playback.js';
import { useCuelists, useProgramRun } from '../api/program.js';
import type { CuelistListItem } from '../api/program.js';
import { useReviews } from '../api/reviews.js';
import { useCan } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { useClosedCuelists, useCuelistTabRequest } from '../state/closed-cuelists.js';
import { cueFocus, useCueFocus } from '../state/cue-focus.js';
import { editTarget, useLiveRequests } from '../state/edit-target.js';
import { ContextMenu } from '../ui/context-menu.js';
import type { ContextMenuItem } from '../ui/context-menu.js';
import { ConfirmDialog } from '../ui/dialog.js';
import { Button } from '../ui/button.js';
import { PlusIcon } from '../ui/icons.js';
import { ImportIcon } from '../ui/m8-icons.js';
import panel from '../ui/panel.module.css';
import { PlayIcon } from '../ui/program-icons.js';
import { useToast } from '../ui/toast.js';
import menu from '../workspace/menu.module.css';
import { CuelistDialog } from './cuelist-dialog.js';
import { CuelistMidiDialog } from './cuelist-midi-dialog.js';
import { CuelistTimecodeDialog } from './cuelist-timecode-dialog.js';
import { CueSheetView } from './cue-sheet.js';
import { RenumberDialog } from './renumber-dialog.js';
import type { Layout } from './cue-sheet.js';
import { LiveView, useProgrammerHeld } from './live-view.js';
import { definePanel } from './panel-definition.js';
import type { PanelProps } from './panel-definition.js';
import { PcoImportWizard } from './pco-import-wizard.js';
import { PendingCountBadge } from './review-ui.js';
import styles from './cuelist-tabs.module.css';

/** The id of the Live tab (cuelist ids are uuids, so it cannot clash). */
export const LIVE_TAB = 'live';

const LAYOUT_KEY = 'beacon.cueSheet.layout';

const isLayout = (value: unknown): value is Layout =>
  value === 'vertical' || value === 'horizontal';

/**
 * The panel's own choices (cue layout and the selected tab): kept in the panel's parameters
 * (saved with the workspace layout) and, for the layout, in local storage so it also sticks where
 * there is no workspace. Storage may be blocked.
 */
function usePanelChoices(props: PanelProps) {
  const params = props.params as Record<string, unknown> | undefined;
  const [layout, setLayout] = useState<Layout>(() => {
    const fromParams = params?.['layout'];
    if (isLayout(fromParams)) return fromParams;
    try {
      const stored = window.localStorage.getItem(LAYOUT_KEY);
      if (isLayout(stored)) return stored;
    } catch {
      // Storage is not available: start vertical.
    }
    return 'vertical';
  });
  const [tab, setTab] = useState<string | null>(() => {
    const fromParams = params?.['tab'];
    return typeof fromParams === 'string' ? fromParams : null;
  });
  const save = (next: Record<string, unknown>) => {
    try {
      props.api?.updateParameters(next);
    } catch {
      // Not inside a workspace.
    }
  };
  const chooseLayout = (next: Layout) => {
    setLayout(next);
    save({ layout: next, tab });
    try {
      window.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // Storage is not available: the choice lasts until the panel closes.
    }
  };
  const chooseTab = (next: string) => {
    setTab(next);
    save({ layout, tab: next });
  };
  return { layout, chooseLayout, tab, chooseTab };
}

type DialogState =
  | { kind: 'create' }
  | { kind: 'edit'; cuelist: CuelistListItem }
  | { kind: 'delete'; cuelist: CuelistListItem }
  | { kind: 'timecode'; cuelist: CuelistListItem }
  | { kind: 'midi'; cuelist: CuelistListItem }
  | { kind: 'renumber'; cuelist: CuelistListItem }
  | { kind: 'import' }
  | null;

interface CuelistTabProps {
  cuelist: CuelistListItem;
  selected: boolean;
  pending: number;
  /** The tab menu: the ⋮ button of the selected tab, and a right-click on any tab. */
  menuItems: readonly ContextMenuItem[];
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>) => void;
}

/** One tab: the cuelist's name, a green dot (and a thin bar while it fades) when it is running. */
function CuelistTab(props: CuelistTabProps) {
  const { t } = useTranslation();
  const { cuelist, selected } = props;
  const active = useActiveCue(cuelist.id);
  const fading = active !== null && active.progress < 1;
  return (
    <div
      className={`${styles.tabWrap} ${selected ? styles.selected : ''}`}
      data-running={active ? 'true' : undefined}
      data-paused={active?.paused ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
    >
      <button
        type="button"
        role="tab"
        id={`cuelist-tab-${cuelist.id}`}
        className={styles.tab}
        aria-selected={selected}
        aria-controls="cuelist-tabpanel"
        tabIndex={selected ? 0 : -1}
        data-tab={cuelist.id}
        data-number={cuelist.number}
        title={t('cuelistTabs.tabTitle', { number: cuelist.number })}
        onClick={props.onSelect}
        onKeyDown={props.onKeyDown}
        onContextMenu={props.onContextMenu}
      >
        {active?.paused ? (
          <span
            className={styles.pausedMark}
            role="img"
            aria-label={t('cuelistTabs.paused')}
            data-testid="tab-paused"
          />
        ) : active ? (
          <span
            className={styles.dot}
            role="img"
            aria-label={t('cuelistTabs.running')}
            data-testid="tab-running"
          />
        ) : null}
        <span className={styles.label}>{cuelist.name}</span>
        {props.pending > 0 ? <PendingCountBadge count={props.pending} /> : null}
        {fading ? (
          <span
            className={styles.bar}
            role="progressbar"
            aria-label={t('playback.progress', { name: cuelist.name })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(active.progress * 100)}
          >
            <span className={styles.barFill} style={{ width: `${active.progress * 100}%` }} />
          </span>
        ) : null}
      </button>
      {selected && props.menuItems.length > 0 ? (
        <Menu.Root>
          <Menu.Trigger asChild>
            <button
              type="button"
              className={styles.kebab}
              aria-label={t('cuelistTabs.options', { name: cuelist.name })}
              data-testid="cuelist-options"
            >
              <span aria-hidden="true">⋮</span>
            </button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className={menu.content} align="start" sideOffset={4}>
              {props.menuItems.map((item) => [
                item.separatorBefore ? (
                  <Menu.Separator key={`${item.id}-sep`} className={menu.separator} />
                ) : null,
                <Menu.Item
                  key={item.id}
                  className={menu.item}
                  disabled={item.disabled === true}
                  title={item.title}
                  data-testid={`cuelist-menu-${item.id}`}
                  onSelect={item.onSelect}
                >
                  {item.label}
                </Menu.Item>,
              ])}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      ) : null}
    </div>
  );
}

/** The Live tab: always first; a badge shows how many values are set by hand. */
function LiveTab(props: {
  selected: boolean;
  onSelect: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { t } = useTranslation();
  const held = useProgrammerHeld();
  const total = held.values + held.effects;
  return (
    <div
      className={`${styles.tabWrap} ${styles.liveWrap} ${props.selected ? styles.selected : ''}`}
      data-selected={props.selected ? 'true' : undefined}
      data-holding={total > 0 ? 'true' : undefined}
    >
      <button
        type="button"
        role="tab"
        id="cuelist-tab-live"
        className={styles.tab}
        aria-selected={props.selected}
        aria-controls="cuelist-tabpanel"
        tabIndex={props.selected ? 0 : -1}
        data-tab={LIVE_TAB}
        title={t('cuelistTabs.liveTitle')}
        onClick={props.onSelect}
        onKeyDown={props.onKeyDown}
      >
        <span className={styles.label}>{t('cuelistTabs.live')}</span>
        {total > 0 ? (
          <span className={styles.liveBadge} data-testid="live-badge">
            <span aria-hidden="true">{total}</span>
            <span className="sr-only">{t('cuelistTabs.liveBadge', { count: total })}</span>
          </span>
        ) : null}
      </button>
    </div>
  );
}

/**
 * Cuelists (SPEC §10.2): one panel with a tab strip inside it. Each tab is one cuelist, in show
 * order, showing its cues (vertical table or horizontal strip) and its GO / Back / Release. The
 * Live tab comes first and shows what is set by hand (the programmer) like a cue, with Clear.
 * The "+" tab creates a cuelist (or imports one from Planning Center); the options button on the
 * selected tab renames, edits, duplicates or deletes it. This replaces the old Cuelists pool and
 * the Cue Sheet panel: a cuelist is created, run and edited from its own tab.
 */
function CuelistTabsPanel(props: PanelProps) {
  const { t } = useTranslation();
  const can = useCan();
  const canEdit = can('program.edit');
  const canLive = canEdit && can('programmer.live');
  const canRun = can('playback.run');
  const canSurfaces = can('surfaces.configure');
  const { closed, close } = useClosedCuelists();
  const tabRequest = useCuelistTabRequest();
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; cuelistId: string } | null>(null);
  const toast = useToast();
  const run = useProgramRun();
  const cuelists = useCuelists();
  const reviews = useReviews();
  const focus = useCueFocus();
  const { layout, chooseLayout, tab, chooseTab } = usePanelChoices(props);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busy, setBusy] = useState(false);
  const strip = useRef<HTMLDivElement>(null);

  // Height limits of the panel's group. Never so short that the header (the tab strip and the
  // toolbar with its buttons) collapses. The horizontal strip is also fixed at the smallest
  // height that shows the whole header and a few cues; the vertical table can be resized.
  const group = props.api?.group;
  useEffect(() => {
    if (!group) return;
    const unit = Number.parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue('--control-h'),
    );
    const control = Number.isFinite(unit) && unit > 0 ? unit : 34;
    const header = Math.round(control * 2 + 48);
    if (layout === 'horizontal') {
      const height = Math.round(control * 7 + 16);
      group.api.setConstraints({ minimumHeight: height, maximumHeight: height });
      group.api.setSize({ height });
    } else {
      group.api.setConstraints({ minimumHeight: header, maximumHeight: Number.MAX_SAFE_INTEGER });
    }
  }, [group, layout]);

  const allLists = cuelists.data;
  // Closed cuelists have no tab (they still exist and may still be playing).
  const lists = useMemo(() => allLists?.filter((l) => !closed.includes(l.id)), [allLists, closed]);
  const ids = useMemo<string[]>(() => (lists ?? []).map((l) => l.id), [lists]);
  const allIds = useMemo<string[]>(() => (allLists ?? []).map((l) => l.id), [allLists]);

  // The tab that is shown: the chosen one when it still exists, else the focused cuelist, the
  // first cuelist, or Live.
  const selected = useMemo<string | null>(() => {
    if (!lists) return null;
    if (tab === LIVE_TAB && canLive) return LIVE_TAB;
    if (tab !== null && ids.includes(tab)) return tab;
    if (focus.cuelistId !== null && ids.includes(focus.cuelistId)) return focus.cuelistId;
    return ids[0] ?? null;
  }, [lists, tab, canLive, ids, focus.cuelistId]);
  const selectedList = lists?.find((l) => l.id === selected) ?? null;

  // The dockview tab shows the selected cuelist's name, or "Live".
  const title = selected === LIVE_TAB ? t('cuelistTabs.live') : (selectedList?.name ?? null);
  const { api } = props;
  useEffect(() => {
    if (title) api?.setTitle?.(title);
  }, [api, title]);

  // Forget a focused cuelist that is gone.
  useEffect(() => {
    if (allLists) cueFocus.retainCuelists(new Set(allIds));
  }, [allLists, allIds]);

  // File > Open cuelist… and File > New cuelist… bring a tab to the front.
  const seenTabRequest = useRef(tabRequest);
  useEffect(() => {
    if (!tabRequest || tabRequest === seenTabRequest.current) return;
    if (!ids.includes(tabRequest.cuelistId)) return;
    seenTabRequest.current = tabRequest;
    chooseTab(tabRequest.cuelistId);
    cueFocus.focusCuelist(tabRequest.cuelistId);
    // chooseTab only writes state and the panel parameters.
  }, [tabRequest, ids]);

  // A cuelist focused elsewhere (a GO in the Playback panel, a cue picked in another panel)
  // brings its tab to the front, unless the user is on Live.
  const lastFocus = useRef<string | null>(focus.cuelistId);
  useEffect(() => {
    const changed = lastFocus.current !== focus.cuelistId;
    lastFocus.current = focus.cuelistId;
    if (changed && focus.cuelistId !== null && ids.includes(focus.cuelistId) && tab !== LIVE_TAB) {
      if (tab !== focus.cuelistId) chooseTab(focus.cuelistId);
    }
    // chooseTab only writes state and the panel parameters.
  }, [focus.cuelistId, ids, tab]);

  // The selected cuelist is the workspace's focused cuelist (Space, the Cue Editor, Preview).
  useEffect(() => {
    if (selectedList && cueFocus.get().cuelistId === null) cueFocus.focusCuelist(selectedList.id);
  }, [selectedList]);

  // The Live tab is the edit target "your programmer"; a cuelist tab publishes its selected
  // cue itself (the cue sheet). A closed panel hands the target back to Live.
  useEffect(() => {
    if (selected === LIVE_TAB) editTarget.setLive();
  }, [selected]);
  useEffect(() => () => editTarget.setLive(), []);

  // "Back to Live" in the plan, the programmer or the inspector brings the Live tab forward.
  const liveRequests = useLiveRequests();
  const seenLiveRequests = useRef(liveRequests);
  useEffect(() => {
    if (liveRequests === seenLiveRequests.current) return;
    seenLiveRequests.current = liveRequests;
    if (canLive && selected !== LIVE_TAB) chooseTab(LIVE_TAB);
    // chooseTab only writes state and the panel parameters.
  }, [liveRequests]);

  const select = (id: string) => {
    chooseTab(id);
    if (id !== LIVE_TAB) cueFocus.focusCuelist(id);
  };

  const order = useMemo(() => [...(canLive ? [LIVE_TAB] : []), ...ids], [canLive, ids]);
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const at = order.indexOf(selected ?? '');
    const next = order[(at + (event.key === 'ArrowRight' ? 1 : -1) + order.length) % order.length];
    if (next === undefined) return;
    select(next);
    window.requestAnimationFrame(() =>
      strip.current?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(next)}"]`)?.focus(),
    );
  };

  const guarded = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
    } finally {
      setBusy(false);
    }
  };

  const duplicate = (cuelist: CuelistListItem) =>
    guarded(async () => {
      const copy = await run(cuelistDuplicate, { cuelistId: cuelist.id });
      select(copy.id);
      toast.push({ kind: 'success', message: t('cuelists.duplicated', { name: copy.name }) });
    });

  const remove = (cuelist: CuelistListItem) =>
    guarded(async () => {
      await run(cuelistDelete, { cuelistId: cuelist.id });
      setDialog(null);
      toast.push({ kind: 'success', message: t('cuelists.deleted', { name: cuelist.name }) });
    });

  const releaseList = (cuelist: CuelistListItem) =>
    guarded(async () => {
      await run(cuelistRelease, { cuelistId: cuelist.id });
    });

  /** The tab menu of a cuelist (the ⋮ button and a right-click on the tab). */
  const menuItemsOf = (cuelist: CuelistListItem): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    if (canEdit) {
      items.push(
        {
          id: 'edit',
          label: t('cuelistTabs.optionsEdit'),
          onSelect: () => setDialog({ kind: 'edit', cuelist }),
        },
        {
          id: 'duplicate',
          label: t('cuelistTabs.optionsDuplicate'),
          onSelect: () => void duplicate(cuelist),
        },
        {
          id: 'renumber',
          label: t('cuelistTabs.optionsRenumber'),
          onSelect: () => setDialog({ kind: 'renumber', cuelist }),
        },
        {
          id: 'timecode',
          label: t('cuelistTabs.optionsTimecode'),
          onSelect: () => setDialog({ kind: 'timecode', cuelist }),
        },
      );
    }
    if (canSurfaces) {
      items.push({
        id: 'midi',
        label: t('cuelistTabs.optionsMidi'),
        onSelect: () => setDialog({ kind: 'midi', cuelist }),
      });
    }
    if (canRun) {
      items.push({
        id: 'release',
        label: t('cuelistTabs.optionsRelease'),
        title: t('cuelistTabs.optionsReleaseTitle'),
        separatorBefore: items.length > 0,
        onSelect: () => void releaseList(cuelist),
      });
    }
    items.push({
      id: 'close',
      label: t('cuelistTabs.optionsClose'),
      title: t('cuelistTabs.optionsCloseTitle'),
      separatorBefore: items.length > 0 && !canRun,
      onSelect: () => close(cuelist.id),
    });
    if (canEdit) {
      items.push({
        id: 'delete',
        label: t('cuelistTabs.optionsDelete'),
        separatorBefore: true,
        onSelect: () => setDialog({ kind: 'delete', cuelist }),
      });
    }
    return items;
  };
  const menuList = tabMenu ? (lists?.find((l) => l.id === tabMenu.cuelistId) ?? null) : null;

  let body;
  if (cuelists.isError) {
    body = (
      <div className={panel.empty} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (cuelists.isPending) {
    body = <p className={panel.muted}>{t('common.loading')}</p>;
  } else if (selected === LIVE_TAB) {
    body = <LiveView />;
  } else if (selectedList) {
    body = (
      <CueSheetView
        key={selectedList.id}
        cuelistId={selectedList.id}
        layout={layout}
        onLayout={chooseLayout}
      />
    );
  } else if ((allLists?.length ?? 0) > 0) {
    body = (
      <div className={panel.empty}>
        <p>{t('cuelistTabs.allClosed')}</p>
      </div>
    );
  } else {
    body = (
      <div className={panel.empty}>
        <p>{canEdit ? t('cuelistTabs.empty') : t('cuelistTabs.emptyView')}</p>
        {canEdit ? (
          <div className={styles.emptyActions}>
            <Button variant="primary" size="touch" onClick={() => setDialog({ kind: 'create' })}>
              {t('cuelists.create')}
            </Button>
            <Button size="touch" onClick={() => setDialog({ kind: 'import' })}>
              <ImportIcon size={16} />
              {t('pco.import.button')}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className={`${panel.root} ${styles.root}`}>
      <div className={styles.strip} role="tablist" aria-label={t('cuelistTabs.tabs')} ref={strip}>
        {canLive ? (
          <LiveTab
            selected={selected === LIVE_TAB}
            onSelect={() => select(LIVE_TAB)}
            onKeyDown={onTabKeyDown}
          />
        ) : null}
        {(lists ?? []).map((cuelist) => (
          <CuelistTab
            key={cuelist.id}
            cuelist={cuelist}
            selected={selected === cuelist.id}
            pending={(reviews.data ?? []).filter((r) => r.cuelistId === cuelist.id).length}
            menuItems={menuItemsOf(cuelist)}
            onSelect={() => select(cuelist.id)}
            onKeyDown={onTabKeyDown}
            onContextMenu={(event) => {
              event.preventDefault();
              setTabMenu({ x: event.clientX, y: event.clientY, cuelistId: cuelist.id });
            }}
          />
        ))}
        {canEdit ? (
          <Menu.Root>
            <Menu.Trigger asChild>
              <button
                type="button"
                className={`${styles.tab} ${styles.add}`}
                aria-label={t('cuelistTabs.add')}
                title={t('cuelistTabs.addTitle')}
                data-testid="cuelist-add"
              >
                <PlusIcon size={16} />
              </button>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className={menu.content} align="start" sideOffset={4}>
                <Menu.Item className={menu.item} onSelect={() => setDialog({ kind: 'create' })}>
                  <PlayIcon size={16} />
                  {t('cuelistTabs.newCuelist')}
                </Menu.Item>
                <Menu.Item className={menu.item} onSelect={() => setDialog({ kind: 'import' })}>
                  <ImportIcon size={16} />
                  {t('cuelistTabs.importPco')}
                </Menu.Item>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        ) : null}
      </div>
      <div
        className={styles.body}
        role="tabpanel"
        id="cuelist-tabpanel"
        aria-labelledby={selected ? `cuelist-tab-${selected}` : undefined}
      >
        {body}
      </div>
      {tabMenu && menuList ? (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          label={t('cuelistTabs.options', { name: menuList.name })}
          items={menuItemsOf(menuList)}
          onClose={() => setTabMenu(null)}
        />
      ) : null}

      {canSurfaces ? (
        <CuelistMidiDialog
          cuelist={dialog?.kind === 'midi' ? dialog.cuelist : null}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {canEdit ? (
        <>
          <RenumberDialog
            cuelistId={dialog?.kind === 'renumber' ? dialog.cuelist.id : null}
            onClose={() => setDialog(null)}
          />
          <CuelistDialog
            state={dialog?.kind === 'create' || dialog?.kind === 'edit' ? dialog : null}
            onClose={() => setDialog(null)}
          />
          <PcoImportWizard
            open={dialog?.kind === 'import'}
            onOpenChange={(open) => {
              if (!open) setDialog(null);
            }}
          />
          <CuelistTimecodeDialog
            cuelist={dialog?.kind === 'timecode' ? dialog.cuelist : null}
            onClose={() => setDialog(null)}
          />
          <ConfirmDialog
            open={dialog?.kind === 'delete'}
            onOpenChange={(open) => {
              if (!open) setDialog(null);
            }}
            title={t('cuelists.deleteTitle', {
              name: dialog?.kind === 'delete' ? dialog.cuelist.name : '',
            })}
            message={t('cuelists.deleteMessage', {
              count: dialog?.kind === 'delete' ? dialog.cuelist.cueCount : 0,
            })}
            confirmLabel={t('cuelists.delete')}
            danger
            busy={busy}
            onConfirm={() => dialog?.kind === 'delete' && void remove(dialog.cuelist)}
          />
        </>
      ) : null}
    </div>
  );
}

export const cuelistTabsPanel = definePanel({
  id: 'cuelistTabs',
  titleKey: 'cuelistTabs.panelTitle',
  descriptionKey: 'cuelistTabs.panelDescription',
  icon: PlayIcon,
  component: CuelistTabsPanel,
  permission: 'show.view',
  singleton: true,
  dynamicTitle: true,
});
