import { Component, useState } from 'react';
import type { ErrorInfo, FunctionComponent, ReactNode } from 'react';
import type {
  IDockviewHeaderActionsProps,
  IDockviewPanelHeaderProps,
  IDockviewPanelProps,
} from 'dockview-react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../api/session.js';
import { getPanel } from '../panels/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import { Button } from '../ui/button.js';
import { PortalContainerContext } from '../ui/dialog.js';
import { CloseIcon, FloatIcon, PopoutIcon } from '../ui/icons.js';
import styles from './workspace.module.css';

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

/** Tab with the translated title, icon and a close button. */
export function PanelTab({ api }: IDockviewPanelHeaderProps) {
  const { t } = useTranslation();
  const definition = getPanel(api.component);
  const Icon = definition?.icon;
  return (
    <div className={styles.tab}>
      {Icon ? <Icon size={16} /> : null}
      <span className={styles.tabTitle}>{definition ? t(definition.titleKey) : api.title}</span>
      <button
        type="button"
        className={styles.tabClose}
        aria-label={t('workspace.closePanel')}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          api.close();
        }}
      >
        <CloseIcon size={14} />
      </button>
    </div>
  );
}

/** Group header buttons: pop out into a window, float, or dock back. */
export function GroupActions({ api, containerApi, group }: IDockviewHeaderActionsProps) {
  const { t } = useTranslation();
  const location = api.location.type;
  const dock = () => {
    const target = containerApi.groups.find((candidate) => candidate.api.location.type === 'grid');
    if (target && target !== group) api.moveTo({ group: target, position: 'center' });
  };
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
          <button
            type="button"
            className={styles.groupButton}
            title={t('workspace.popout')}
            aria-label={t('workspace.popout')}
            onClick={() => void containerApi.addPopoutGroup(group, { popoutUrl: POPOUT_URL })}
          >
            <PopoutIcon size={16} />
          </button>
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
