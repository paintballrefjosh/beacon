import { BeaconError } from '@beacon/core';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
import { Button } from '../ui/button.js';
import { ErrorBanner, Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { CredentialField } from './credential-field.js';
import type { CredentialMode } from './credential-field.js';
import styles from './auth.module.css';
import { BrandMark } from './brand-mark.js';

/** Name + PIN (touch keypad) or password sign-in. */
export function LoginScreen() {
  const { t } = useTranslation();
  const auth = useAuth();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<CredentialMode>('pin');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const notice = auth.state.status === 'anonymous' ? auth.state.notice : undefined;

  const canSubmit = name.trim().length > 0 && secret.length > 0 && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await auth.login(
        mode === 'pin'
          ? { name: name.trim(), pin: secret }
          : { name: name.trim(), password: secret },
      );
    } catch (caught) {
      setError(
        BeaconError.is(caught) && caught.code === 'UNAUTHORIZED'
          ? t('auth.wrongCredentials')
          : errorMessage(t, caught),
      );
      setSecret('');
      setBusy(false);
    }
  };

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };

  return (
    <main className={styles.page}>
      <form className={styles.card} onSubmit={onFormSubmit} aria-labelledby="login-title">
        <BrandMark titleId="login-title" />
        <p className={styles.subtitle}>{t('auth.loginPrompt')}</p>
        {notice ? (
          <div className={styles.notice} role="status">
            {notice === 'sessionExpired' ? t('auth.sessionExpired') : t('auth.loggedOut')}
          </div>
        ) : null}
        <Field label={t('auth.name')}>
          <input
            className={controls.input}
            value={name}
            autoComplete="username"
            autoCapitalize="words"
            autoFocus
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <CredentialField
          mode={mode}
          onModeChange={setMode}
          value={secret}
          onChange={setSecret}
          onSubmit={() => void submit()}
          disabled={busy}
          submitLabel={t('keypad.enter')}
          autoComplete="current-password"
        />
        {error ? <ErrorBanner title={error} /> : null}
        <Button type="submit" variant="primary" size="touch" disabled={!canSubmit}>
          {busy ? t('auth.signingIn') : t('auth.signIn')}
        </Button>
      </form>
    </main>
  );
}
