import { ROLES, tokenCreate } from '@beacon/core';
import type { Role } from '@beacon/core';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { mcpSettingsUpdate, useMcpSettings } from '../api/mcp-settings.js';
import { useCan } from '../api/session.js';
import { useCommand } from '../api/use-command.js';
import { queryKeys } from '../lib/changes.js';
import { copyText } from '../lib/clipboard.js';
import {
  TOKEN_PLACEHOLDER,
  mcpUrl,
  remoteCommand,
  remoteConfig,
  stdioConfig,
} from '../lib/mcp-config.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Modal } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import { useToast } from '../ui/toast.js';
import admin from './admin.module.css';
import styles from './connect-ai-dialog.module.css';

/** A block of text to copy: a title, the text itself and a Copy button. */
function Snippet(props: { title: string; hint?: string; text: string; copyLabel: string }) {
  const { t } = useTranslation();
  const toast = useToast();
  const copy = async () => {
    const ok = await copyText(props.text);
    toast.push({
      kind: ok ? 'success' : 'warning',
      message: ok ? t('connectAi.copied') : t('connectAi.copyFailed'),
    });
  };
  return (
    <div className={styles.snippet}>
      <div className={styles.snippetHead}>
        <h4 className={styles.snippetTitle}>{props.title}</h4>
        <Button aria-label={props.copyLabel} onClick={() => void copy()}>
          {t('connectAi.copy')}
        </Button>
      </div>
      {props.hint ? <p className={admin.note}>{props.hint}</p> : null}
      <pre className={styles.code} tabIndex={0} aria-label={props.title}>
        <code>{props.text}</code>
      </pre>
    </div>
  );
}

/** The switch for `mcp.enabled` (Admins with `system.settings`); everyone else sees the state. */
function EnabledSwitch() {
  const { t } = useTranslation();
  const mcp = useMcpSettings();
  const toggle = useCommand(mcpSettingsUpdate, { invalidate: [queryKeys.settings] });
  if (!mcp.allowed) return null;
  return (
    <div className={styles.status} data-enabled={mcp.enabled ? 'true' : 'false'}>
      <label className={controls.checkbox}>
        <input
          type="checkbox"
          checked={mcp.enabled}
          disabled={mcp.loading || toggle.isPending}
          onChange={(event) => toggle.mutate({ 'mcp.enabled': event.target.checked })}
        />
        <span>{t('connectAi.enabledLabel')}</span>
      </label>
      <p className={admin.note} role="status">
        {mcp.enabled ? t('connectAi.enabledOn') : t('connectAi.enabledOff')}
      </p>
    </div>
  );
}

/**
 * "Connect an AI assistant" (SPEC §11): what MCP is in plain words, a token for the assistant,
 * the address and ready-to-paste settings for AI apps, and what keeps the show safe. The token's
 * secret lives only in this dialog's state, until it is closed.
 */
export function ConnectAiDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The server's address as an AI app reaches it (default: this page's origin). */
  origin?: string;
}) {
  const { open, onOpenChange } = props;
  const { t } = useTranslation();
  const toast = useToast();
  const can = useCan();
  const origin = props.origin ?? window.location.origin;
  const [name, setName] = useState('AI assistant');
  const [role, setRole] = useState<Role>('programmer');
  const [submitted, setSubmitted] = useState(false);
  const [created, setCreated] = useState<{ name: string; secret: string } | null>(null);

  const create = useCommand(tokenCreate, {
    invalidate: [queryKeys.tokens],
    onSuccess: (result) => setCreated({ name: result.token.name, secret: result.secret }),
  });

  const close = (next: boolean) => {
    if (!next) {
      // The secret is gone for good once the dialog closes.
      setCreated(null);
      setSubmitted(false);
      setName('AI assistant');
      setRole('programmer');
    }
    onOpenChange(next);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    if (name.trim() === '') return;
    create.mutate({ name: name.trim(), role });
  };

  const copySecret = async () => {
    if (!created) return;
    const ok = await copyText(created.secret);
    toast.push({
      kind: ok ? 'success' : 'warning',
      message: ok ? t('admin.tokens.copied') : t('admin.tokens.copyFailed'),
    });
  };

  const token = created?.secret ?? TOKEN_PLACEHOLDER;
  const canCreate = can('integrations.manage');

  return (
    <Modal
      open={open}
      onOpenChange={close}
      title={t('connectAi.title')}
      description={t('connectAi.intro')}
      wide
      footer={
        <Button size="touch" variant="primary" onClick={() => close(false)}>
          {t('connectAi.done')}
        </Button>
      }
    >
      <div className={admin.stack}>
        <EnabledSwitch />

        <section className={styles.step} aria-labelledby="connect-ai-what">
          <h3 id="connect-ai-what" className={styles.stepTitle}>
            {t('connectAi.whatTitle')}
          </h3>
          <p className={admin.note}>{t('connectAi.whatBody')}</p>
        </section>

        <section className={styles.step} aria-labelledby="connect-ai-step1">
          <h3 id="connect-ai-step1" className={styles.stepTitle}>
            {t('connectAi.step1Title')}
          </h3>
          <p className={admin.note}>{t('connectAi.step1Body')}</p>
          {created ? (
            <div className={admin.stack}>
              <p className={admin.warning} role="alert">
                {t('connectAi.secretWarning', { name: created.name })}
              </p>
              <code className={admin.secret} data-testid="connect-secret">
                {created.secret}
              </code>
              <div>
                <Button onClick={() => void copySecret()}>{t('admin.tokens.copy')}</Button>
              </div>
            </div>
          ) : canCreate ? (
            <form className={admin.stack} onSubmit={submit} noValidate>
              <div className={admin.formGrid}>
                <Field
                  label={t('connectAi.tokenName')}
                  error={
                    submitted && name.trim() === '' ? t('admin.tokens.nameRequired') : undefined
                  }
                >
                  <input
                    className={controls.input}
                    value={name}
                    maxLength={200}
                    autoComplete="off"
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
                <Field label={t('connectAi.tokenRole')}>
                  <select
                    className={controls.select}
                    value={role}
                    onChange={(event) => setRole(event.target.value as Role)}
                  >
                    {ROLES.map((candidate) => (
                      <option key={candidate} value={candidate}>
                        {candidate === 'programmer'
                          ? t('connectAi.recommended', { role: t(`roles.${candidate}`) })
                          : t(`roles.${candidate}`)}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <p className={admin.note}>{t(`connectAi.roleHint.${role}`)}</p>
              {role === 'admin' ? (
                <p className={admin.warning} role="alert">
                  {t('connectAi.adminWarning')}
                </p>
              ) : null}
              <div>
                <Button variant="primary" type="submit" disabled={create.isPending}>
                  {t('connectAi.createToken')}
                </Button>
              </div>
            </form>
          ) : (
            <p className={admin.note}>{t('connectAi.askAdmin')}</p>
          )}
        </section>

        <section className={styles.step} aria-labelledby="connect-ai-step2">
          <h3 id="connect-ai-step2" className={styles.stepTitle}>
            {t('connectAi.step2Title')}
          </h3>
          <p className={admin.note}>{t('connectAi.step2Body')}</p>
          <Snippet
            title={t('connectAi.addressTitle')}
            hint={t('connectAi.addressHint')}
            text={mcpUrl(origin)}
            copyLabel={t('connectAi.copyAddress')}
          />
          {created ? null : <p className={admin.note}>{t('connectAi.placeholderNote')}</p>}
          <Snippet
            title={t('connectAi.remoteTitle')}
            hint={t('connectAi.remoteHint')}
            text={remoteConfig(origin, token)}
            copyLabel={t('connectAi.copyRemote')}
          />
          <Snippet
            title={t('connectAi.claudeCodeTitle')}
            text={remoteCommand(origin, token)}
            copyLabel={t('connectAi.copyClaudeCode')}
          />
          <Snippet
            title={t('connectAi.stdioTitle')}
            hint={t('connectAi.stdioHint')}
            text={stdioConfig(origin, token)}
            copyLabel={t('connectAi.copyStdio')}
          />
        </section>

        <section className={styles.step} aria-labelledby="connect-ai-safety">
          <h3 id="connect-ai-safety" className={styles.stepTitle}>
            {t('connectAi.safetyTitle')}
          </h3>
          <ul className={styles.safety}>
            <li>{t('connectAi.safetyBlind')}</li>
            <li>{t('connectAi.safetyReview')}</li>
            <li>{t('connectAi.safetyLock')}</li>
            <li>{t('connectAi.safetyRevoke')}</li>
          </ul>
        </section>
      </div>
    </Modal>
  );
}
