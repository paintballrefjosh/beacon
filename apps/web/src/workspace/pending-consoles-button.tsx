import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useIgnoreConsole, usePendingConsoles } from '../api/pending-consoles.js';
import type { PendingConsole } from '../api/pending-consoles.js';
import { surfaceSetupRequest } from '../state/surface-setup.js';
import { toZoomed } from '../state/ui-zoom.js';
import { Button } from '../ui/button.js';
import { BellIcon } from '../ui/icons.js';
import { useToast } from '../ui/toast.js';
import styles from './pending-consoles.module.css';

/**
 * An alert for MIDI devices that are plugged in but not set up as a control surface (SPEC
 * §12.1): a bell with a count next to Show Lock, only for people who may configure surfaces and
 * only while something waits. It opens a small list with Set up (the Consoles page, with the
 * add-surface dialog prefilled) and Dismiss (ignore the device) for each device. A device that
 * shows up while the app is open also gets a brief toast.
 */
export function PendingConsolesButton({ onSetUp }: { onSetUp: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const { waiting, loaded } = usePendingConsoles();
  const ignore = useIgnoreConsole();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const popover = useRef<HTMLDivElement | null>(null);
  /** Where the list hangs: under the bell, drawn above the bar (which clips what overflows it). */
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);
  const listId = useId();

  const setUp = (device: PendingConsole) => {
    setOpen(false);
    surfaceSetupRequest.request({
      name: device.templateName ?? device.name,
      inputName: device.inputName,
      outputName: device.outputName,
      templateId: device.templateId,
    });
    onSetUp();
  };

  // A toast for a device that appears while the app is open (not for ones there at page load).
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!loaded) return;
    const known = seen.current;
    seen.current = new Set(waiting.map((device) => device.id));
    if (known === null) return;
    for (const device of waiting) {
      if (known.has(device.id)) continue;
      toast.push({
        kind: 'info',
        message: t('pendingConsoles.toast', { name: device.name }),
        action: { label: t('pendingConsoles.setUp'), onClick: () => setUp(device) },
      });
    }
    // `setUp` only reads the latest props; the list is what matters.
  }, [loaded, waiting]);

  // Close on Escape and on a click anywhere else.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (root.current?.contains(target) || popover.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [open]);
  // Nothing left to show: the list closes with the last device.
  useEffect(() => {
    if (waiting.length === 0) setOpen(false);
  }, [waiting.length]);

  if (waiting.length === 0) return null;
  const label = t('pendingConsoles.alert', { count: waiting.length });
  return (
    <div className={styles.root} ref={root}>
      <Button
        size="touch"
        className={styles.bell}
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        title={label}
        data-testid="pending-consoles"
        data-count={waiting.length}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor({
            top: toZoomed(rect.bottom + 6),
            right: toZoomed(Math.max(8, window.innerWidth - rect.right)),
          });
          setOpen((value) => !value);
        }}
      >
        <BellIcon />
        <span className={styles.badge} aria-hidden="true">
          {waiting.length}
        </span>
      </Button>
      {open && anchor
        ? createPortal(
            <div
              ref={popover}
              style={{ top: anchor.top, right: anchor.right }}
              id={listId}
              role="dialog"
              aria-label={t('pendingConsoles.title')}
              className={styles.popover}
              data-testid="pending-consoles-list"
            >
              <h2 className={styles.title}>{t('pendingConsoles.title')}</h2>
              <ul className={styles.list}>
                {waiting.map((device) => (
                  <li key={device.id} className={styles.item} data-testid={`pending-${device.id}`}>
                    <span className={styles.name}>
                      {t('pendingConsoles.notSetUp', { name: device.name })}
                    </span>
                    {device.templateName ? (
                      <span className={styles.hint}>
                        {t('pendingConsoles.suggestion', { template: device.templateName })}
                      </span>
                    ) : null}
                    <span className={styles.actions}>
                      <Button
                        variant="primary"
                        aria-label={t('pendingConsoles.setUpLabel', { name: device.name })}
                        onClick={() => setUp(device)}
                      >
                        {t('pendingConsoles.setUp')}
                      </Button>
                      <Button
                        aria-label={t('pendingConsoles.dismissLabel', { name: device.name })}
                        title={t('pendingConsoles.dismissHint')}
                        disabled={ignore.isPending}
                        onClick={() =>
                          ignore.mutate({ id: device.id, name: device.name, ignored: true })
                        }
                      >
                        {t('pendingConsoles.dismiss')}
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
