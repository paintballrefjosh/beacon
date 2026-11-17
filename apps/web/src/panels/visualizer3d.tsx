import { useTranslation } from 'react-i18next';
import { CubeIcon } from '../ui/icons.js';
import { definePanel } from './panel-definition.js';
import styles from './visualizer3d.module.css';

/** SPEC §10.2 / M9: the 3D visualizer is the last milestone; this page holds its place. */
function Visualizer3dPanel() {
  const { t } = useTranslation();
  return (
    <div className={styles.root} data-testid="visualizer3d-placeholder">
      <div className={styles.icon}>
        <CubeIcon size={64} />
      </div>
      <h2>{t('visualizer3d.heading')}</h2>
      <p className={styles.badge}>{t('visualizer3d.comingSoon')}</p>
      <p className={styles.description}>{t('visualizer3d.description')}</p>
    </div>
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
