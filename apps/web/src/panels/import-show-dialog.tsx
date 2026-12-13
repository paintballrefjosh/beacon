import type { Show } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan, useClient } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { readShowFile } from '../lib/show-file.js';
import type { ShowFileInfo } from '../lib/show-file.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { ErrorBanner } from '../ui/field.js';
import { useToast } from '../ui/toast.js';
import styles from './import-show-dialog.module.css';

/**
 * File > Import show…: add the show of a `.beaconshow` file. By default its venue comes along as a
 * new one; when the venue it was exported with is still here, the show can use that instead.
 */
export function ImportShowDialog(props: {
  open: boolean;
  venues: readonly { id: string; name: string }[];
  refresh: readonly (readonly string[])[];
  onClose: () => void;
  onOpenShow: (show: Show) => void;
}) {
  const { t } = useTranslation();
  const client = useClient();
  const canOpen = useCan()('show.open');
  const queryClient = useQueryClient();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [info, setInfo] = useState<ShowFileInfo | null>(null);
  const [venue, setVenue] = useState<'copy' | 'existing'>('copy');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!props.open) return;
    setFile(null);
    setInfo(null);
    setError(null);
  }, [props.open]);

  const here = info ? props.venues.find((known) => known.id === info.venue.id) : undefined;

  const pick = async (next: File) => {
    setError(null);
    setVenue('copy');
    const found = await readShowFile(next).catch(() => null);
    setFile(found ? next : null);
    setInfo(found);
    if (!found) setError(t('importShow.notShowFile'));
  };

  const run = async (openAfter: boolean) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const { show } = await client.importShow(file, { venue: here ? venue : 'copy' });
      await Promise.all(
        props.refresh.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
      toast.push({ kind: 'success', message: t('importShow.done', { name: show.name }) });
      props.onClose();
      if (openAfter) props.onOpenShow(show);
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={(next) => !next && !busy && props.onClose()}
      title={t('importShow.title')}
      description={t('importShow.description')}
      footer={
        <>
          <Button size="touch" disabled={busy} onClick={props.onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant={canOpen ? 'default' : 'primary'}
            disabled={!file || busy}
            onClick={() => void run(false)}
          >
            {busy ? t('importShow.importing') : t('importShow.import')}
          </Button>
          {canOpen ? (
            <Button
              size="touch"
              variant="primary"
              disabled={!file || busy}
              onClick={() => void run(true)}
            >
              {t('importShow.importAndOpen')}
            </Button>
          ) : null}
        </>
      }
    >
      <div className={styles.form}>
        <div>
          <Button size="touch" disabled={busy} onClick={() => input.current?.click()}>
            {file ? t('importShow.chooseOther') : t('importShow.choose')}
          </Button>
          <input
            ref={input}
            type="file"
            hidden
            accept=".beaconshow"
            aria-label={t('importShow.choose')}
            data-testid="import-show-file"
            onChange={(event) => {
              const next = event.target.files?.[0];
              event.target.value = '';
              if (next) void pick(next);
            }}
          />
        </div>
        {error ? <ErrorBanner title={error} /> : null}
        {info ? (
          <dl className={styles.facts}>
            <dt>{t('importShow.show')}</dt>
            <dd>{info.show.name}</dd>
            <dt>{t('importShow.venue')}</dt>
            <dd>{info.venue.name}</dd>
          </dl>
        ) : null}
        {here ? (
          <fieldset className={styles.choices} disabled={busy}>
            <legend>{t('importShow.venue')}</legend>
            {(['copy', 'existing'] as const).map((choice) => (
              <label key={choice} className={controls.checkbox}>
                <input
                  type="radio"
                  name="import-show-venue"
                  checked={venue === choice}
                  onChange={() => setVenue(choice)}
                />
                <span>
                  {choice === 'copy'
                    ? t('importShow.venueCopy')
                    : t('importShow.venueExisting', { name: here.name })}
                  <small className={styles.hint}>
                    {choice === 'copy'
                      ? t('importShow.venueCopyHint')
                      : t('importShow.venueExistingHint')}
                  </small>
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
      </div>
    </Modal>
  );
}
