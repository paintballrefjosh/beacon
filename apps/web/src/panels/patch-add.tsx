import { useTranslation } from 'react-i18next';
import { useCan } from '../api/session.js';
import { PlusIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { AddFixturesForm } from './add-fixtures-form.js';
import { definePanel } from './panel-definition.js';

/**
 * Add fixtures, as a panel of the Patch page: the same form as the toolbar dialog, always on
 * screen. It follows the Library ("Use in patch") and a click on a free address of the universe
 * grid, and outlines on the grid where the new fixtures will land.
 */
function PatchAddPanel() {
  const { t } = useTranslation();
  const canEdit = useCan()('patch.edit');
  return (
    <div className={panel.root}>
      {canEdit ? (
        <AddFixturesForm variant="panel" />
      ) : (
        <p className={panel.empty} role="status">
          {t('patchAdd.readOnly')}
        </p>
      )}
    </div>
  );
}

export const patchAddPanel = definePanel({
  id: 'patchAdd',
  titleKey: 'patchAdd.panelTitle',
  descriptionKey: 'patchAdd.panelDescription',
  icon: PlusIcon,
  component: PatchAddPanel,
  permission: 'show.view',
  singleton: true,
});
