import { useTranslation } from 'react-i18next';
import { Modal } from '../ui/dialog.js';
import { AddFixturesForm } from './add-fixtures-form.js';
import type { FixtureChoice } from './add-fixtures-form.js';

export type { FixtureChoice };

export interface AddFixturesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Open with this fixture type already chosen. */
  initialChoice?: FixtureChoice | undefined;
}

/**
 * "Add fixtures" as a dialog (the Patch toolbar, the Library). The form is shared with the Add
 * fixtures panel; the dialog's content is mounted fresh each time it opens, so it always starts
 * from a clean form.
 */
export function AddFixturesDialog({ open, onOpenChange, initialChoice }: AddFixturesDialogProps) {
  const { t } = useTranslation();
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={t('addFixtures.title')}
      description={t('addFixtures.description')}
    >
      <AddFixturesForm
        variant="dialog"
        initialChoice={initialChoice}
        onDone={() => onOpenChange(false)}
        onCancel={() => onOpenChange(false)}
      />
    </Modal>
  );
}
