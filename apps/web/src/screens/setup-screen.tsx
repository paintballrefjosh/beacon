import { BeaconError } from '@beacon/core';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { Button } from '../ui/button.js';
import { ErrorBanner, Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { setupGuideState } from '../workspace/setup-guide-state.js';
import { BrandMark } from './brand-mark.js';
import { CredentialField } from './credential-field.js';
import type { CredentialMode } from './credential-field.js';
import styles from './auth.module.css';

const MIN_PIN = 4;
const MIN_PASSWORD = 8;

/**
 * First-run setup: create the first Admin. The server accepts this only from its own machine,
 * so from anywhere else the screen explains how to create the Admin with the CLI.
 */
export function SetupScreen() {
  const { t } = useTranslation();
  const auth = useAuth();
  const [name, setName] = useState('Admin');
  const [mode, setMode] = useState<CredentialMode>('pin');
  const [secret, setSecret] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notLocal, setNotLocal] = useState(false);

  const minLength = mode === 'pin' ? MIN_PIN : MIN_PASSWORD;
  const tooShort = secret.length > 0 && secret.length < minLength;
  const mismatch = mode === 'password' && confirm.length > 0 && confirm !== secret;
  const canSubmit =
    name.trim().length > 0 &&
    secret.length >= minLength &&
    (mode === 'pin' || confirm === secret) &&
    !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    // Before signing in: the workspace looks at this as soon as it appears.
    setupGuideState.markPending();
    try {
      await auth.setup(
        mode === 'pin'
          ? { name: name.trim(), pin: secret }
          : { name: name.trim(), password: secret },
      );
    } catch (caught) {
      setupGuideState.clear();
      if (BeaconError.is(caught) && caught.code === 'FORBIDDEN') {
        setNotLocal(true);
      } else if (BeaconError.is(caught) && caught.code === 'CONFLICT') {
        // Somebody else finished setup in the meantime: go on to the login screen.
        void auth.refresh();
        return;
      } else {
        setError(errorMessage(t, caught));
      }
      setBusy(false);
    }
  };

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };

  return (
    <main className={styles.page}>
      <form className={styles.card} onSubmit={onFormSubmit} aria-labelledby="setup-title">
        <BrandMark titleId="setup-title" />
        <h2>{t('setup.title')}</h2>
        <p className={styles.subtitle}>{t('setup.intro')}</p>

        {notLocal ? (
          <div className={styles.explain} role="alert">
            <strong>{t('setup.notLocalTitle')}</strong>
            <p>{t('setup.notLocalBody')}</p>
            <code>beacon-server create-admin --name Admin --pin 1234</code>
            <p>{t('setup.notLocalAlt')}</p>
            <Button onClick={() => void auth.refresh()}>{t('setup.checkAgain')}</Button>
          </div>
        ) : (
          <p className={styles.subtitle}>{t('setup.localOnly')}</p>
        )}

        <Field label={t('setup.adminName')}>
          <input
            className={controls.input}
            value={name}
            autoComplete="username"
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <CredentialField
          mode={mode}
          onModeChange={setMode}
          value={secret}
          onChange={setSecret}
          {...(mode === 'pin' ? { onSubmit: () => void submit() } : {})}
          disabled={busy}
          submitLabel={t('keypad.enter')}
          autoComplete="new-password"
        />
        {tooShort ? (
          <span className={controls.error} role="alert">
            {mode === 'pin'
              ? t('setup.pinTooShort', { min: MIN_PIN })
              : t('setup.passwordTooShort', { min: MIN_PASSWORD })}
          </span>
        ) : null}
        {mode === 'password' ? (
          <Field
            label={t('setup.confirmPassword')}
            error={mismatch ? t('setup.mismatch') : undefined}
          >
            <input
              className={controls.input}
              type="password"
              value={confirm}
              autoComplete="new-password"
              disabled={busy}
              onChange={(event) => setConfirm(event.target.value)}
            />
          </Field>
        ) : null}
        {error ? <ErrorBanner title={error} /> : null}
        <Button type="submit" variant="primary" size="touch" disabled={!canSubmit}>
          {busy ? t('setup.creating') : t('setup.create')}
        </Button>
      </form>
    </main>
  );
}
