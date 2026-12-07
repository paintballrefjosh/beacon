import * as Menu from '@radix-ui/react-dropdown-menu';
import { Component, createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { ErrorInfo, FunctionComponent, ReactNode } from 'react';
import type {
  IDockviewHeaderActionsProps,
  IDockviewPanelHeaderProps,
  IDockviewPanelProps,
} from 'dockview-react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../api/session.js';
import { getPanel } from '../panels/registry.js';
import { unsavedGuards } from '../state/unsaved-guard.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import { Button } from '../ui/button.js';
import { PortalContainerContext } from '../ui/dialog.js';
import {
  boundsOnScreen,
  getScreens,
  screenName,
  supportsWindowManagement,
} from './popout-placement.js';
import type { ScreenInfo } from './popout-placement.js';
import menu from './menu.module.css';
import { CloseIcon, FloatIcon, PopoutIcon } from '../ui/icons.js';
import styles from './workspace.module.css';

/**
 * The layout is locked by an administrator (`layoutLocked` on the session): tabs cannot be
 * closed and groups cannot be floated or popped out. dockview's tab and header components are
 * rendered by dockview, so the flag reaches them through context.
 */
export const LayoutLockContext = createContext(false);

/**
 * The panel id that is the point of the page being shown (`plan2d` on the 2D page): its tab has no
 * close button. `null` on a free-form page.
 */
export const MainPanelContext = createContext<string | null>(null);

/** Opens the "allow screen access" prompt (provided by the workspace). */
export const ScreenAccessContext = createContext<(() => void) | null>(null);

/** Where the popout HTML shell lives (`public/popout.html`). */
export const POPOUT_URL = '/popout.html';

interface BoundaryProps {
  children: ReactNode;
  label: string;
  retry: string;
  message: string;
}

/** A crashing panel must not take the workspace down with it. */
class PanelBoundary extends Component<BoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`Panel "${this.props.label}" crashed`, error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className={styles.panelError} role="alert">
        <p>{this.props.message}</p>
        <Button onClick={() => this.setState({ failed: false })}>{this.props.retry}</Button>
      </div>
    );
  }
}

function PanelFrame({
  definition,
  props,
}: {
  definition: PanelDefinition;
  props: IDockviewPanelProps;
}) {
  const { t } = useTranslation();
  const can = useCan();
  // Dialogs of a panel in a pop-out window must open in that window's document.
  const [body, setBody] = useState<HTMLElement | null>(null);
  const Body = definition.component;
  return (
    <div
      className={styles.panelFrame}
      ref={(element) => {
        const next = element?.ownerDocument.body ?? null;
        setBody((current) => (current === next ? current : next));
      }}
    >
      <PortalContainerContext.Provider value={body}>
        {can(definition.permission) ? (
          <PanelBoundary
            label={definition.id}
            retry={t('common.retry')}
            message={t('workspace.panelCrashed')}
          >
            <Body {...props} />
          </PanelBoundary>
        ) : (
          <div className={styles.panelError} role="alert">
            {t('workspace.panelNoPermission')}
          </div>
        )}
      </PortalContainerContext.Provider>
    </div>
  );
}

/** The dockview component map: one wrapper per registered panel, built once. */
export function buildPanelComponents(
  panels: readonly PanelDefinition[],
): Record<string, FunctionComponent<IDockviewPanelProps>> {
  const components: Record<string, FunctionComponent<IDockviewPanelProps>> = {};
  for (const definition of panels) {
    components[definition.id] = function RegisteredPanel(props: IDockviewPanelProps) {
      return <PanelFrame definition={definition} props={props} />;
    };
  }
  return components;
}

/**
 * Stand-ins for panels that moved to the Settings window. A saved layout may still name one;
 * dockview needs a component to load it, and the workspace closes these panels straight after
 * the layout loads (`dropMovedPanels`), so nothing is ever drawn.
 */
export function buildMovedPanelComponents(
  ids: readonly string[],
): Record<string, FunctionComponent<IDockviewPanelProps>> {
  const components: Record<string, FunctionComponent<IDockviewPanelProps>> = {};
  for (const id of ids)
    components[id] = function MovedPanel() {
      return null;
    };
  return components;
}

/** Tab with the translated title, icon and a close button. */
export function PanelTab({ api }: IDockviewPanelHeaderProps) {
  const { t } = useTranslation();
  const definition = getPanel(api.component);
  const Icon = definition?.icon;
  const Badge = definition?.tabBadge;
  const Mark = definition?.tabMark;
  const locked = useContext(LayoutLockContext);
  const mainPanel = useContext(MainPanelContext);
  const required = mainPanel !== null && api.component === mainPanel;
  // A panel that names its own tab (the selected cuelist) pushes the name through `setTitle`.
  const [ownTitle, setOwnTitle] = useState<string | undefined>(api.title);
  useEffect(() => {
    setOwnTitle(api.title);
    const subscription = api.onDidTitleChange((event) => setOwnTitle(event.title));
    return () => subscription.dispose();
  }, [api]);
  const title =
    definition?.dynamicTitle && ownTitle
      ? ownTitle
      : definition
        ? t(definition.titleKey)
        : ownTitle;
  return (
    <div className={styles.tab}>
      {Icon ? <Icon size={16} /> : null}
      {Mark ? (
        <Mark>
          <span className={styles.tabTitle}>{title}</span>
        </Mark>
      ) : (
        <span className={styles.tabTitle}>{title}</span>
      )}
      {Badge ? <Badge /> : null}
      {locked || required ? null : (
        <button
          type="button"
          className={styles.tabClose}
          aria-label={t('workspace.closePanel')}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            // A panel with unsaved edits asks what to do with them before it goes.
            if (!unsavedGuards.anyDirty(api.id)) {
              api.close();
              return;
            }
            void unsavedGuards.confirmLeave(api.id).then((carryOn) => {
              if (carryOn) api.close();
            });
          }}
        >
          <CloseIcon size={14} />
        </button>
      )}
    </div>
  );
}

/**
 * The pop-out button with a menu: open the group in a window wherever the browser puts it, or
 * (Chrome and Edge, with the Window Management permission) on a chosen screen.
 */
function PopoutMenu({
  group,
  containerApi,
}: Pick<IDockviewHeaderActionsProps, 'group' | 'containerApi'>) {
  const { t } = useTranslation();
  const requestAccess = useContext(ScreenAccessContext);
  const [screens, setScreens] = useState<ScreenInfo[] | null>(null);
  const supported = supportsWindowManagement();
  const popout = (position?: ScreenInfo) =>
    void containerApi.addPopoutGroup(group, {
      popoutUrl: POPOUT_URL,
      ...(position ? { position: boundsOnScreen(position) } : {}),
    });
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (open && supported) void getScreens(false).then(setScreens);
    },
    [supported],
  );
  return (
    <Menu.Root onOpenChange={onOpenChange}>
      <Menu.Trigger asChild>
        <button
          type="button"
          className={styles.groupButton}
          title={t('workspace.popout')}
          aria-label={t('workspace.popout')}
        >
          <PopoutIcon size={16} />
        </button>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className={menu.content} align="end" sideOffset={4}>
          <Menu.Item className={menu.item} onSelect={() => popout()}>
            {t('layout.popoutHere')}
          </Menu.Item>
          {supported ? (
            <>
              <Menu.Separator className={menu.separator} />
              <Menu.Label className={menu.label}>{t('layout.popoutToScreen')}</Menu.Label>
              {screens ? (
                screens.map((screen, index) => (
                  <Menu.Item
                    key={`${screen.label}-${index}`}
                    className={menu.item}
                    onSelect={() => popout(screen)}
                  >
                    {t(screen.isPrimary ? 'layout.screenPrimary' : 'layout.screenLabel', {
                      label: screenName(screen, index),
                      width: screen.width,
                      height: screen.height,
                    })}
                  </Menu.Item>
                ))
              ) : requestAccess ? (
                <Menu.Item className={menu.item} onSelect={requestAccess}>
                  {t('layout.allowScreens')}
                </Menu.Item>
              ) : null}
            </>
          ) : null}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Group header buttons: pop out into a window, float, or dock back. */
export function GroupActions({ api, containerApi, group }: IDockviewHeaderActionsProps) {
  const { t } = useTranslation();
  const locked = useContext(LayoutLockContext);
  const location = api.location.type;
  const dock = () => {
    const target = containerApi.groups.find((candidate) => candidate.api.location.type === 'grid');
    if (target && target !== group) api.moveTo({ group: target, position: 'center' });
  };
  if (locked) return null;
  return (
    <div className={styles.groupActions}>
      {location === 'grid' ? (
        <>
          <button
            type="button"
            className={styles.groupButton}
            title={t('workspace.float')}
            aria-label={t('workspace.float')}
            onClick={() => containerApi.addFloatingGroup(group)}
          >
            <FloatIcon size={16} />
          </button>
          <PopoutMenu group={group} containerApi={containerApi} />
        </>
      ) : (
        <button
          type="button"
          className={styles.groupButton}
          title={t('workspace.dock')}
          aria-label={t('workspace.dock')}
          onClick={dock}
        >
          <PopoutIcon size={16} />
        </button>
      )}
    </div>
  );
}
