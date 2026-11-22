import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../../api/session.js';
import { PlugIcon } from '../../ui/m8-icons.js';
import panel from '../../ui/panel.module.css';
import { defineSection } from '../../settings/section-definition.js';
import styles from './integrations.module.css';
import { INTEGRATION_SECTIONS } from './sections.js';

function IntegrationsPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const sections = INTEGRATION_SECTIONS.filter((section) => can(section.permission));
  const [selected, setSelected] = useState<string | null>(null);
  const current = sections.find((section) => section.id === selected) ?? sections[0];
  const Body = current?.component;

  return (
    <div className={panel.root}>
      <div className={styles.tabs} role="tablist" aria-label={t('integrations.sections.label')}>
        {sections.map((section) => (
          <button
            key={section.id}
            type="button"
            role="tab"
            id={`integration-tab-${section.id}`}
            aria-selected={section.id === current?.id}
            aria-controls={`integration-${section.id}`}
            className={styles.tab}
            onClick={() => setSelected(section.id)}
          >
            {t(section.titleKey)}
          </button>
        ))}
      </div>
      {current && Body ? (
        <div
          role="tabpanel"
          id={`integration-${current.id}`}
          aria-labelledby={`integration-tab-${current.id}`}
          className={styles.body}
        >
          <Body />
        </div>
      ) : null}
    </div>
  );
}

export const integrationsSection = defineSection({
  group: 'setup',
  id: 'integrations',
  titleKey: 'integrations.panelTitle',
  descriptionKey: 'integrations.panelDescription',
  icon: PlugIcon,
  component: IntegrationsPanel,
  permission: 'surfaces.configure',
});
