import { lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { CubeIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { definePanel } from './panel-definition.js';
import type { PanelProps } from './panel-definition.js';

// three.js (about 700 kB) loads only when the panel opens: the main chunk never carries it.
const VisualizerView = lazy(() =>
  import('./viz/visualizer-view.js').then((module) => ({ default: module.VisualizerView })),
);

/** SPEC §10.2 / M9: the 3D visualizer. */
function Visualizer3dPanel(props: PanelProps) {
  const { t } = useTranslation();
  // The dockview panel id keeps the camera and display options per panel instance.
  const panelId = props.api?.id;
  return (
    <Suspense
      fallback={
        <div className={panel.root}>
          <p className={panel.muted} data-testid="visualizer3d-loading">
            {t('visualizer3d.loading')}
          </p>
        </div>
      }
    >
      <VisualizerView {...(panelId ? { panelId } : {})} />
    </Suspense>
  );
}

export const visualizer3dPanel = definePanel({
  id: 'visualizer3d',
  titleKey: 'panels.visualizer3d.title',
  descriptionKey: 'panels.visualizer3d.description',
  icon: CubeIcon,
  component: Visualizer3dPanel,
  permission: 'show.view',
  singleton: true,
});
