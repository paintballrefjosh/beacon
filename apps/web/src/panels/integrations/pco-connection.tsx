import { pcoConfigure, pcoDisconnect, pcoTest } from '@beacon/core';
import type { PcoStatus } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { pcoKeys, usePcoStatus } from '../../api/pco.js';
import { useCommand } from '../../api/use-command.js';
import { formatDateTime } from '../../i18n/format.js';
import { errorMessage } from '../../lib/errors.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { ConfirmDialog } from '../../ui/dialog.js';
import { Field } from '../../ui/field.js';
import { useToast } from '../../ui/toast.js';
import admin from '../admin.module.css';
import styles from './integrations.module.css';

/** Where a Personal Access Token is created. */
export const PCO_TOKEN_URL = 'https://api.planningcenteronline.com/personal_access_tokens';

/**
 * The Planning Center connection (an "Integrations" section): the Application ID and Secret of
 * a Personal Access Token. The secret is only ever typed here, never shown again: the server
 * returns the Application ID and the result of the last test, nothing else.
 */
export function PcoConnection() {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const status = usePcoStatus();
  const [appId, setAppId] = useState('');
  const [secret, setSecret] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const publish = (next: PcoStatus) => {
    queryClient.setQueryData(pcoKeys.status, next);
    // What Planning Center lists depends on the token: forget the cached lists.
    void queryClient.invalidateQueries({ queryKey: [...pcoKeys.all, 'service-types'] });
    void queryClient.invalidateQueries({ queryKey: [...pcoKeys.all, 'plans'] });
  };

  const configure = useCommand(pcoConfigure, {
    toastErrors: false,
    onSuccess: (next) => {
      publish(next);
      setSecret('');
      setAppId('');
      setReplacing(false);
      setProblem(null);
      if (next.lastTest?.ok) {
        toast.push({ kind: 'success', message: next.lastTest.message });
      }
    },
  });
  const test = useCommand(pcoTest, { toastErrors: false, onSuccess: publish });
  const disconnect = useCommand(pcoDisconnect, {
    onSuccess: (next) => {
      publish(next);
      setConfirmDisconnect(false);
      toast.push({ kind: 'success', message: t('pco.connection.disconnected') });
    },
  });

  const data = status.data;
  const showForm = data !== undefined && (!data.configured || replacing);
  const busy = configure.isPending || test.isPending || disconnect.isPending;
  const canSubmit = appId.trim() !== '' && secret.trim() !== '' && !busy;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setProblem(null);
    configure.mutate(
      { appId: appId.trim(), secret: secret.trim(), verify: true },
      { onError: (error) => setProblem(errorMessage(t, error)) },
    );
  };

  const runTest = () => {
    setProblem(null);
    test.mutate({}, { onError: (error) => setProblem(errorMessage(t, error)) });
  };

  let current;
  if (status.isError) {
    current = (
      <div className={controls.errorBanner} role="alert">
        {t('errors.loadFailed')}
      </div>
    );
  } else if (!data) {
    current = <p className={styles.muted}>{t('common.loading')}</p>;
  } else if (!data.configured) {
    current = (
      <p className={styles.state} data-state="off" role="status">
        {t('pco.connection.notConnected')}
      </p>
    );
  } else {
    const last = data.lastTest;
    current = (
      <div className={styles.current}>
        <p className={styles.state} data-state={last ? (last.ok ? 'ok' : 'bad') : 'unknown'}>
          {t('pco.connection.configuredAs', { appId: data.appId ?? '' })}
        </p>
        {last ? (
          <p
            className={styles.testResult}
            data-ok={last.ok ? 'true' : 'false'}
            role="status"
            data-testid="pco-last-test"
          >
            <strong>{last.ok ? t('pco.connection.testOk') : t('pco.connection.testFailed')}</strong>{' '}
            {last.message}
            <span className={styles.when}> · {formatDateTime(last.at)}</span>
          </p>
        ) : (
          <p className={styles.muted}>{t('pco.connection.neverTested')}</p>
        )}
        <div className={styles.actions}>
          <Button disabled={busy} onClick={runTest}>
            {test.isPending ? t('pco.connection.testing') : t('pco.connection.test')}
          </Button>
          <Button
            disabled={busy}
            onClick={() => {
              setReplacing((r) => !r);
              setProblem(null);
            }}
          >
            {t('pco.connection.replace')}
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => setConfirmDisconnect(true)}>
            {t('pco.connection.disconnect')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <section className={admin.group} aria-label={t('pco.connection.title')}>
      <h2 className={admin.groupTitle}>{t('pco.connection.title')}</h2>
      <p className={admin.note}>{t('pco.connection.intro')}</p>
      {current}

      {showForm ? (
        <form className={styles.form} onSubmit={submit} autoComplete="off">
          <div className={admin.formGrid}>
            <Field label={t('pco.connection.appId')}>
              <input
                className={controls.input}
                value={appId}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                onChange={(event) => setAppId(event.target.value)}
              />
            </Field>
            <Field label={t('pco.connection.secret')} hint={t('pco.connection.secretHint')}>
              <input
                className={controls.input}
                type="password"
                value={secret}
                spellCheck={false}
                autoComplete="new-password"
                onChange={(event) => setSecret(event.target.value)}
              />
            </Field>
          </div>
          <div className={styles.actions}>
            <Button type="submit" variant="primary" disabled={!canSubmit}>
              {configure.isPending ? t('pco.connection.connecting') : t('pco.connection.connect')}
            </Button>
            {replacing ? (
              <Button
                disabled={busy}
                onClick={() => {
                  setReplacing(false);
                  setSecret('');
                  setAppId('');
                }}
              >
                {t('common.cancel')}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}

      {problem ? (
        <div className={controls.errorBanner} role="alert">
          {problem}
        </div>
      ) : null}

      <details className={styles.help}>
        <summary>{t('pco.connection.helpTitle')}</summary>
        <ol>
          <li>
            {t('pco.connection.helpStep1')}{' '}
            <a href={PCO_TOKEN_URL} target="_blank" rel="noopener noreferrer">
              {t('pco.connection.helpLink')}
            </a>
          </li>
          <li>{t('pco.connection.helpStep2')}</li>
          <li>{t('pco.connection.helpStep3')}</li>
        </ol>
        <p className={admin.note}>{t('pco.connection.helpPrivacy')}</p>
      </details>

      <ConfirmDialog
        open={confirmDisconnect}
        onOpenChange={setConfirmDisconnect}
        title={t('pco.connection.disconnectTitle')}
        message={t('pco.connection.disconnectMessage')}
        confirmLabel={t('pco.connection.disconnect')}
        danger
        busy={disconnect.isPending}
        onConfirm={() => disconnect.mutate({})}
      />
    </section>
  );
}
