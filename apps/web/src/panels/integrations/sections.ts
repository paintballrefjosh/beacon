import type { Permission } from '@beacon/core';
import type { ComponentType } from 'react';
import type { TranslationKey } from '../../i18n/index.js';
import { ConnectedApps } from './connected-apps.js';
import { PcoConnection } from './pco-connection.js';
import { ProPresenterConnections } from './propresenter-connections.js';

/** One section of the Integrations panel. Add an integration by adding an entry here. */
export interface IntegrationSection {
  /** Stable id (used for the tab and test ids). */
  id: string;
  titleKey: TranslationKey;
  /** What an actor needs to see (and use) this section. */
  permission: Permission | null;
  component: ComponentType;
}

export const INTEGRATION_SECTIONS: readonly IntegrationSection[] = [
  {
    id: 'pco',
    titleKey: 'integrations.sections.pco',
    permission: 'integrations.manage',
    component: PcoConnection,
  },
  {
    id: 'propresenter',
    titleKey: 'integrations.sections.propresenter',
    permission: 'surfaces.configure',
    component: ProPresenterConnections,
  },
  {
    id: 'apps',
    titleKey: 'integrations.sections.apps',
    permission: 'surfaces.configure',
    component: ConnectedApps,
  },
];
