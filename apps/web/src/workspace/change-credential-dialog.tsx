import { PASSWORD_MIN_LENGTH } from '@beacon/core';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { usePinLength } from '../api/admin.js';
import { useClient, useMe } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { ErrorBanner, Field } from '../ui/field.js';
import { useToast } from '../ui/toast.js';
import styles from '../panels/import-show-dialog.module.css';

/** The user menu's "Change PIN or password…": for your own account, no Admin needed. */
export function ChangeCredentialDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const client = useClient();
  const pinLength = usePinLength(useMe().actor.role, props.open);
  const toast = useToast();
  const [kind, setKind] = useState<'pin' | 'password'>('pin');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!props.open) return;
    setCurrent('');
    setNext('');
    setAgain('');
    setError(null);
  }, [props.open]);

  const min = kind === 'pin' ? pinLength : PASSWORD_MIN_LENGTH;
  const tooShort = next.length > 0 && next.length < min;
  const mismatch = again.length > 0 && again !== next;
  const valid = current.length > 0 && next.length >= min && again === next;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      await client.changeCredential(
        kind === 'pin' ? { current, pin: next } : { current, password: next },
      );
      toast.push({ kind: 'success', message: t('changeCredential.done') });
      props.onOpenChange(false);
    } catch (caught) {
      setError(errorMessage(t, caught));
    } finally {
      setBusy(false);
    }
  };

  const digits = (value: string) => (kind === 'pin' ? value.replace(/\D/g, '') : value);
  const inputMode = kind === 'pin' ? 'numeric' : 'text';
  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={t('changeCredential.title')}
      description={t('changeCredential.description')}
      footer={
        <>
          <Button size="touch" onClick={() => props.onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            size="touch"
            variant="primary"
            type="submit"
            form="change-credential"
            disabled={!valid || busy}
          >
            {t('common.save')}
          </Button>
        </>
      }
    >
      <form id="change-credential" className={styles.form} onSubmit={(event) => void submit(event)}>
        <Field label={t('changeCredential.current')}>
          <input
            className={controls.input}
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(event) => setCurrent(event.target.value)}
          />
        </Field>
        <Field
          label={kind === 'pin' ? t('changeCredential.newPin') : t('changeCredential.newPassword')}
          error={
            tooShort
              ? t(kind === 'pin' ? 'setup.pinTooShort' : 'setup.passwordTooShort', {
                  min,
                })
              : undefined
          }
        >
          <input
            className={controls.input}
            type="password"
            autoComplete="new-password"
            inputMode={inputMode}
            value={next}
            onChange={(event) => setNext(digits(event.target.value))}
          />
        </Field>
        <Field
          label={t('changeCredential.again')}
          error={mismatch ? t('changeCredential.mismatch') : undefined}
        >
          <input
            className={controls.input}
            type="password"
            autoComplete="new-password"
            inputMode={inputMode}
            value={again}
            onChange={(event) => setAgain(digits(event.target.value))}
          />
        </Field>
        <div>
          <Button
            variant="ghost"
            onClick={() => {
              setKind(kind === 'pin' ? 'password' : 'pin');
              setNext('');
              setAgain('');
            }}
          >
            {kind === 'pin' ? t('auth.usePassword') : t('auth.usePin')}
          </Button>
        </div>
        {error ? <ErrorBanner title={error} /> : null}
      </form>
    </Modal>
  );
}
