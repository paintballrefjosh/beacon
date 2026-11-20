import type { ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import type { TranslationKey } from '../i18n/index.js';
import panel from '../ui/panel.module.css';
import { PlugIcon } from '../ui/m8-icons.js';
import { definePanel } from './panel-definition.js';
import { PcoConnection } from './integrations/pco-connection.js';
import styles from './integrations/integrations.module.css';

/** One section of the Integrations panel: a connection to an outside service. */
export interface IntegrationSection {
  /** Stable id (used as the DOM id and test hook). */
  id: string;
  /** i18n key of the section's title in the panel's section list. */
  titleKey: TranslationKey;
  component: ComponentType;
}

/**
 * The sections of the Integrations panel, top to bottom. To add an integration, create its
 * section component (one file in `src/panels/integrations/`) and add it here.
 */
export const INTEGRATION_SECTIONS: readonly IntegrationSection[] = [
  { id: 'pco', titleKey: 'pco.connection.title', component: PcoConnection },
];

/**
 * Integrations (Admin): the connections to outside services. Machine-level settings, so it needs
 * `integrations.manage`. Planning Center (Personal Access Token) lives here.
 */
function IntegrationsPanel() {
  const { t } = useTranslation();
  return (
    <div className={panel.root} aria-label={t('integrations.panelTitle')}>
      <div className={styles.sections}>
        {INTEGRATION_SECTIONS.map((section) => {
          const Section = section.component;
          return (
            <div key={section.id} data-integration={section.id}>
              <Section />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const integrationsPanel = definePanel({
  id: 'integrations',
  titleKey: 'integrations.panelTitle',
  descriptionKey: 'integrations.panelDescription',
  icon: PlugIcon,
  component: IntegrationsPanel,
  permission: 'integrations.manage',
  singleton: true,
});
