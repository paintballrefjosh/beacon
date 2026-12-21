import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../api/session.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import { artnetRequests } from '../workspace/artnet-request.js';
import { ArtnetDevicesView } from './artnet-devices.js';

/**
 * The Art-Net devices window (SPEC §8.1.1): the Setup menu, the status bar and Output Settings
 * open it over whatever page is shown, so there is room to view and manage the list. Mounted
 * once in the workspace; it listens to {@link artnetRequests}.
 */
export function ArtnetDevicesHost() {
  const { t } = useTranslation();
  const can = useCan();
  const allowed = can('output.configure');
  const [open, setOpen] = useState(false);
  /** Counts the requests that ask to see the nodes that are not mapped. */
  const [focus, setFocus] = useState<number | undefined>(undefined);

  useEffect(
    () =>
      artnetRequests.subscribe((request) => {
        if (!allowed) return;
        setFocus((current) => (request.focus === 'unmapped' ? (current ?? 0) + 1 : undefined));
        setOpen(true);
      }),
    [allowed],
  );

  if (!allowed) return null;
  return (
    <Modal
      open={open}
      onOpenChange={setOpen}
      title={t('artnet.modalTitle')}
      description={t('artnet.panelDescription')}
      wide
      footer={
        <Button onClick={() => setOpen(false)} data-testid="artnet-close">
          {t('common.close')}
        </Button>
      }
    >
      <ArtnetDevicesView {...(focus !== undefined ? { focusUnmapped: focus } : {})} />
    </Modal>
  );
}
