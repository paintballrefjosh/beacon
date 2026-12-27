import { backupRun, settingsUpdate } from '@beacon/core';
import type { Settings } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAdminSettings } from '../api/admin.js';
import { useBackupStatus } from '../api/backups.js';
import { useCommand } from '../api/use-command.js';
import { formatDateTime } from '../i18n/format.js';
import { queryKeys } from '../lib/changes.js';
import { defineSection } from '../settings/section-definition.js';
import { useReportUnsaved } from '../settings/unsaved.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { Field } from '../ui/field.js';
import { SaveIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import admin from './admin.module.css';

const KEEP = { min: 1, max: 365 };

const megabytes = (bytes: number) =>
  (bytes / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 });

function draftOf(settings: Settings) {
  return {
    enabled: settings['backup.enabled'],
    folder: settings['backup.folder'],
    time: settings['backup.time'],
    keep: String(settings['backup.keep']),
  };
}

function BackupStatusView({ unsaved }: { unsaved: boolean }) {
  const { t } = useTranslation();
  const status = useBackupStatus().data;
  const queryClient = useQueryClient();
  // When it is refused, the status says what is wrong with the folder.
  const refresh = () => void queryClient.invalidateQueries({ queryKey: queryKeys.backups });
  const run = useCommand(backupRun, { toastErrors: false });
  if (!status) return <p className={panel.muted}>{t('common.loading')}</p>;
  const problem = status.problem === 'unset' ? null : status.problem;
  return (
    <section className={admin.group} aria-label={t('backups.statusTitle')}>
      <h2 className={admin.groupTitle}>{t('backups.statusTitle')}</h2>
      {problem ? (
        <p className={admin.warning} role="alert">
          {t(`backups.problem.${problem}`)}
        </p>
      ) : status.failure ? (
        <p className={admin.warning} role="alert">
          {t('backups.failed', {
            when: formatDateTime(status.failure.at),
            problem: t(`backups.problem.${status.failure.problem}`),
          })}
          {status.failure.problem === 'other' ? ` (${status.failure.message})` : ''}
        </p>
      ) : null}
      {status.sameDrive ? <p className={admin.warning}>{t('backups.sameDrive')}</p> : null}
      <p className={admin.note} data-testid="backup-last">
        {status.last
          ? t('backups.last', {
              when: formatDateTime(status.last.at),
              size: megabytes(status.last.bytes),
            })
          : t('backups.never')}{' '}
        {status.nextAt ? t('backups.next', { when: formatDateTime(status.nextAt) }) : ''}
      </p>
      <div className={admin.row}>
        <Button
          disabled={unsaved || status.running || run.isPending || status.problem === 'unset'}
          onClick={() => run.mutate({}, { onSettled: refresh })}
        >
          {t(status.running ? 'backups.running' : 'backups.runNow')}
        </Button>
        {unsaved ? <span className={panel.muted}>{t('backups.saveFirst')}</span> : null}
      </div>
      {status.backups.length > 0 ? (
        <table className={panel.table} data-testid="backup-list">
          <thead>
            <tr>
              <th scope="col">{t('backups.colName')}</th>
              <th scope="col">{t('backups.colMade')}</th>
              <th scope="col">{t('backups.colSize')}</th>
            </tr>
          </thead>
          <tbody>
            {status.backups.map((backup) => (
              <tr key={backup.name}>
                <td>{backup.name}</td>
                <td>{formatDateTime(backup.at)}</td>
                <td>{t('backups.size', { size: megabytes(backup.bytes) })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <p className={admin.note}>{t('backups.restoreNote')}</p>
    </section>
  );
}

function BackupsForm({ settings }: { settings: Settings }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [draft, setDraft] = useState(() => draftOf(settings));
  const saved = draftOf(settings);
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  useReportUnsaved(changed);
  const set = (patch: Partial<typeof draft>) => setDraft((now) => ({ ...now, ...patch }));

  const keep = Number(draft.keep);
  const keepError =
    draft.keep.trim() === '' || !Number.isInteger(keep) || keep < KEEP.min || keep > KEEP.max
      ? t('backups.keepError', KEEP)
      : undefined;
  const folderError =
    draft.enabled && draft.folder.trim() === '' ? t('backups.folderNeeded') : undefined;
  const timeError = draft.time === '' ? t('backups.timeNeeded') : undefined;

  const save = useCommand(settingsUpdate, {
    invalidate: [queryKeys.settings, queryKeys.backups],
    onSuccess: (updated) => {
      setDraft(draftOf(updated));
      toast.push({ kind: 'success', message: t('admin.settings.saved') });
    },
  });

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        <Button
          variant="primary"
          disabled={!changed || save.isPending || !!(keepError ?? folderError ?? timeError)}
          onClick={() =>
            save.mutate({
              'backup.enabled': draft.enabled,
              'backup.folder': draft.folder.trim(),
              'backup.time': draft.time,
              'backup.keep': keep,
            })
          }
        >
          {t('admin.settings.save')}
        </Button>
        <Button disabled={!changed || save.isPending} onClick={() => setDraft(saved)}>
          {t('admin.settings.discard')}
        </Button>
        <span className={panel.spacer} />
        {changed ? <span className={panel.muted}>{t('admin.settings.unsaved')}</span> : null}
      </div>

      <section className={admin.group} aria-label={t('backups.title')}>
        <h2 className={admin.groupTitle}>{t('backups.title')}</h2>
        <p className={admin.note}>{t('backups.note')}</p>
        <label className={controls.checkbox}>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(event) => set({ enabled: event.target.checked })}
          />
          {t('backups.enabled')}
        </label>
        <Field label={t('backups.folder')} hint={t('backups.folderHint')} error={folderError}>
          <input
            className={controls.input}
            value={draft.folder}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => set({ folder: event.target.value })}
          />
        </Field>
        <div className={admin.formGrid}>
          <Field label={t('backups.time')} error={timeError}>
            <input
              className={controls.input}
              type="time"
              value={draft.time}
              onChange={(event) => set({ time: event.target.value })}
            />
          </Field>
          <Field label={t('backups.keep')} error={keepError}>
            <input
              className={controls.input}
              type="number"
              inputMode="numeric"
              min={KEEP.min}
              max={KEEP.max}
              step={1}
              value={draft.keep}
              onChange={(event) => set({ keep: event.target.value })}
            />
          </Field>
        </div>
        <p className={admin.note}>{t('backups.privacy')}</p>
      </section>
      <BackupStatusView unsaved={changed} />
    </div>
  );
}

function BackupsPanel() {
  const { t } = useTranslation();
  const settings = useAdminSettings();
  if (settings.data) return <BackupsForm settings={settings.data} />;
  return (
    <div className={panel.root}>
      {settings.isError ? (
        <p role="alert">{t('errors.loadFailed')}</p>
      ) : (
        <p className={panel.muted}>{t('common.loading')}</p>
      )}
    </div>
  );
}

export const backupsSection = defineSection({
  group: 'setup',
  id: 'backups',
  titleKey: 'backups.sectionTitle',
  descriptionKey: 'backups.panelDescription',
  icon: SaveIcon,
  component: BackupsPanel,
  permission: 'system.settings',
});
