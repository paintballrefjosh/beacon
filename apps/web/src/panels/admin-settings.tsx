import { settingsUpdate } from '@beacon/core';
import type { Settings, SettingsPatch } from '@beacon/core';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAdminSettings } from '../api/admin.js';
import { useCommand } from '../api/use-command.js';
import { queryKeys } from '../lib/changes.js';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import controls from '../ui/controls.module.css';
import { SettingsIcon } from '../ui/icons.js';
import panel from '../ui/panel.module.css';
import { useToast } from '../ui/toast.js';
import admin from './admin.module.css';
import { defineSection } from '../settings/section-definition.js';
import { useReportUnsaved } from '../settings/unsaved.js';

/** The form's working copy: numbers stay text while they are typed. */
export interface SettingsDraft {
  confirmReleaseAll: boolean;
  confirmRestoreHouse: boolean;
  /** Back uses its own time (`backTime`) instead of the target cue's timing. */
  backTimeEnabled: boolean;
  backTime: string;
  /** What Back does on the first cue of a cuelist that has no choice of its own. */
  backFromFirst: Settings['playback.backFromFirst'];
  snapAt: '0' | '0.5';
  restoreHouseReleaseSec: string;
  clearAfterRecord: boolean;
  createHouseLook: boolean;
  host: string;
  port: string;
  startupMode: Settings['startup.mode'];
}

export type SettingsErrorKey = 'backTime' | 'restoreHouseReleaseSec' | 'host' | 'port';

export type SettingsErrors = Partial<Record<SettingsErrorKey, 'required' | 'range' | 'format'>>;

export function draftFrom(settings: Settings): SettingsDraft {
  const back = settings['playback.backTimeSec'];
  return {
    confirmReleaseAll: settings['playback.confirmReleaseAll'],
    confirmRestoreHouse: settings['playback.confirmRestoreHouse'],
    backTimeEnabled: back !== null,
    backTime: back === null ? '' : String(back),
    backFromFirst: settings['playback.backFromFirst'],
    snapAt: settings['playback.snapAt'] === 0.5 ? '0.5' : '0',
    restoreHouseReleaseSec: String(settings['playback.restoreHouseReleaseSec']),
    clearAfterRecord: settings['programmer.clearAfterRecord'],
    createHouseLook: settings['venue.createHouseLook'],
    host: settings['network.host'],
    port: String(settings['network.port']),
    startupMode: settings['startup.mode'],
  };
}

const MAX_SECONDS = 3600;

function parseSeconds(text: string): number | 'required' | 'range' {
  if (text.trim() === '') return 'required';
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= MAX_SECONDS ? value : 'range';
}

/**
 * Check the draft and turn the changed fields into a `settings.update` patch. Returns the
 * errors (nothing is saved while there are any) and the patch of what differs from `settings`.
 */
export function buildSettingsPatch(
  draft: SettingsDraft,
  settings: Settings,
): { patch: SettingsPatch; errors: SettingsErrors } {
  const errors: SettingsErrors = {};
  const patch: SettingsPatch = {};

  if (draft.confirmReleaseAll !== settings['playback.confirmReleaseAll']) {
    patch['playback.confirmReleaseAll'] = draft.confirmReleaseAll;
  }
  if (draft.confirmRestoreHouse !== settings['playback.confirmRestoreHouse']) {
    patch['playback.confirmRestoreHouse'] = draft.confirmRestoreHouse;
  }

  let backTime: number | null = null;
  if (draft.backTimeEnabled) {
    const parsed = parseSeconds(draft.backTime);
    if (typeof parsed === 'string') errors.backTime = parsed;
    else backTime = parsed;
  }
  if (!errors.backTime && backTime !== settings['playback.backTimeSec']) {
    patch['playback.backTimeSec'] = backTime;
  }

  if (draft.backFromFirst !== settings['playback.backFromFirst']) {
    patch['playback.backFromFirst'] = draft.backFromFirst;
  }

  const snapAt = draft.snapAt === '0.5' ? 0.5 : 0;
  if (snapAt !== settings['playback.snapAt']) patch['playback.snapAt'] = snapAt;

  const release = parseSeconds(draft.restoreHouseReleaseSec);
  if (typeof release === 'string') errors.restoreHouseReleaseSec = release;
  else if (release !== settings['playback.restoreHouseReleaseSec']) {
    patch['playback.restoreHouseReleaseSec'] = release;
  }

  if (draft.clearAfterRecord !== settings['programmer.clearAfterRecord']) {
    patch['programmer.clearAfterRecord'] = draft.clearAfterRecord;
  }
  if (draft.createHouseLook !== settings['venue.createHouseLook']) {
    patch['venue.createHouseLook'] = draft.createHouseLook;
  }

  const host = draft.host.trim();
  if (host === '') errors.host = 'required';
  else if (!/^[A-Za-z0-9.:_-]+$/.test(host) || host.length > 253) errors.host = 'format';
  else if (host !== settings['network.host']) patch['network.host'] = host;

  const port = Number(draft.port);
  if (draft.port.trim() === '') errors.port = 'required';
  else if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'range';
  else if (port !== settings['network.port']) patch['network.port'] = port;

  if (draft.startupMode !== settings['startup.mode']) patch['startup.mode'] = draft.startupMode;

  return { patch, errors };
}

function Group(props: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className={admin.group} aria-label={props.title}>
      <h2 className={admin.groupTitle}>{props.title}</h2>
      {props.note ? <p className={admin.note}>{props.note}</p> : null}
      {props.children}
    </section>
  );
}

function Check(props: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div>
      <label className={controls.checkbox}>
        <input
          type="checkbox"
          checked={props.checked}
          onChange={(event) => props.onChange(event.target.checked)}
        />
        {props.label}
      </label>
      {props.hint ? <div className={controls.hint}>{props.hint}</div> : null}
    </div>
  );
}

function SettingsForm({ settings }: { settings: Settings }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [draft, setDraft] = useState<SettingsDraft>(() => draftFrom(settings));
  const [submitted, setSubmitted] = useState(false);
  // The patch holds only what this form changed, measured against what it was opened with, so
  // another Admin's change to a field left alone is never overwritten.
  const [baseline, setBaseline] = useState(settings);
  const { patch, errors } = buildSettingsPatch(draft, baseline);
  const changed = Object.keys(patch).length > 0;
  useReportUnsaved(changed);
  const hasErrors = Object.keys(errors).length > 0;
  const restartNeeded = 'network.host' in patch || 'network.port' in patch;

  const save = useCommand(settingsUpdate, {
    invalidate: [queryKeys.settings],
    onSuccess: (updated) => {
      setSubmitted(false);
      setDraft(draftFrom(updated));
      setBaseline(updated);
      toast.push({ kind: 'success', message: t('admin.settings.saved') });
    },
  });

  const set = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const errorText = (key: SettingsErrorKey) => {
    const kind = submitted ? errors[key] : undefined;
    return kind ? t(`admin.settings.error.${key}.${kind}`) : undefined;
  };

  const submit = () => {
    setSubmitted(true);
    if (hasErrors || !changed) return;
    save.mutate(patch);
  };

  return (
    <div className={panel.root}>
      <div className={panel.toolbar}>
        <Button variant="primary" disabled={!changed || save.isPending} onClick={submit}>
          {t('admin.settings.save')}
        </Button>
        <Button
          disabled={!changed || save.isPending}
          onClick={() => {
            setDraft(draftFrom(settings));
            setBaseline(settings);
            setSubmitted(false);
          }}
        >
          {t('admin.settings.discard')}
        </Button>
        <span className={panel.spacer} />
        {changed ? <span className={panel.muted}>{t('admin.settings.unsaved')}</span> : null}
      </div>
      {restartNeeded ? (
        <p className={admin.warning} role="status">
          {t('admin.settings.restartNeeded')}
        </p>
      ) : null}

      <Group title={t('admin.settings.playback')} note={t('admin.settings.playbackNote')}>
        <Check
          label={t('admin.settings.confirmReleaseAll')}
          checked={draft.confirmReleaseAll}
          onChange={(value) => set('confirmReleaseAll', value)}
        />
        <Check
          label={t('admin.settings.confirmRestoreHouse')}
          hint={t('admin.settings.confirmRestoreHouseHint')}
          checked={draft.confirmRestoreHouse}
          onChange={(value) => set('confirmRestoreHouse', value)}
        />
        <div className={admin.formGrid}>
          <Field
            label={t('admin.settings.restoreHouseReleaseSec')}
            hint={t('admin.settings.restoreHouseReleaseSecHint')}
            error={errorText('restoreHouseReleaseSec')}
          >
            <input
              className={controls.input}
              type="number"
              inputMode="decimal"
              min={0}
              max={MAX_SECONDS}
              step="any"
              value={draft.restoreHouseReleaseSec}
              onChange={(event) => set('restoreHouseReleaseSec', event.target.value)}
            />
          </Field>
          <Field label={t('admin.settings.snapAt')} hint={t('admin.settings.snapAtHint')}>
            <select
              className={controls.select}
              value={draft.snapAt}
              onChange={(event) => set('snapAt', event.target.value as SettingsDraft['snapAt'])}
            >
              <option value="0">{t('admin.settings.snapStart')}</option>
              <option value="0.5">{t('admin.settings.snapHalf')}</option>
            </select>
          </Field>
        </div>
        <Check
          label={t('admin.settings.backTimeEnabled')}
          hint={t('admin.settings.backTimeHint')}
          checked={draft.backTimeEnabled}
          onChange={(value) => set('backTimeEnabled', value)}
        />
        <div className={admin.formGrid}>
          <Field
            label={t('admin.settings.backFromFirst')}
            hint={t('admin.settings.backFromFirstHint')}
          >
            <select
              className={controls.select}
              value={draft.backFromFirst}
              onChange={(event) =>
                set('backFromFirst', event.target.value as SettingsDraft['backFromFirst'])
              }
            >
              <option value="stay">{t('backFromFirst.stay')}</option>
              <option value="release">{t('backFromFirst.release')}</option>
              <option value="last">{t('backFromFirst.last')}</option>
            </select>
          </Field>
        </div>
        {draft.backTimeEnabled ? (
          <div className={admin.formGrid}>
            <Field label={t('admin.settings.backTime')} error={errorText('backTime')}>
              <input
                className={controls.input}
                type="number"
                inputMode="decimal"
                min={0}
                max={MAX_SECONDS}
                step="any"
                value={draft.backTime}
                onChange={(event) => set('backTime', event.target.value)}
              />
            </Field>
          </div>
        ) : null}
      </Group>

      <Group title={t('admin.settings.programmer')}>
        <Check
          label={t('admin.settings.clearAfterRecord')}
          hint={t('admin.settings.clearAfterRecordHint')}
          checked={draft.clearAfterRecord}
          onChange={(value) => set('clearAfterRecord', value)}
        />
      </Group>

      <Group title={t('admin.settings.venue')}>
        <Check
          label={t('admin.settings.createHouseLook')}
          hint={t('admin.settings.createHouseLookHint')}
          checked={draft.createHouseLook}
          onChange={(value) => set('createHouseLook', value)}
        />
      </Group>

      <Group title={t('admin.settings.server')} note={t('admin.settings.serverNote')}>
        <div className={admin.formGrid}>
          <Field
            label={t('admin.settings.host')}
            hint={t('admin.settings.hostHint')}
            error={errorText('host')}
          >
            <input
              className={controls.input}
              value={draft.host}
              autoComplete="off"
              onChange={(event) => set('host', event.target.value)}
            />
          </Field>
          <Field label={t('admin.settings.port')} error={errorText('port')}>
            <input
              className={controls.input}
              type="number"
              inputMode="numeric"
              min={1}
              max={65535}
              value={draft.port}
              onChange={(event) => set('port', event.target.value)}
            />
          </Field>
          <Field label={t('admin.settings.startupMode')}>
            <select
              className={controls.select}
              value={draft.startupMode}
              onChange={(event) =>
                set('startupMode', event.target.value as SettingsDraft['startupMode'])
              }
            >
              <option value="onOpen">{t('admin.settings.startupOnOpen')}</option>
              <option value="onBoot">{t('admin.settings.startupOnBoot')}</option>
            </select>
          </Field>
        </div>
      </Group>
    </div>
  );
}

function SettingsPanel() {
  const { t } = useTranslation();
  const settings = useAdminSettings();
  if (settings.isPending) {
    return (
      <div className={panel.root}>
        <p className={panel.muted}>{t('common.loading')}</p>
      </div>
    );
  }
  if (settings.isError || !settings.data) {
    return (
      <div className={panel.root}>
        <p role="alert">{t('errors.loadFailed')}</p>
      </div>
    );
  }
  return <SettingsForm settings={settings.data} />;
}

export const adminSettingsSection = defineSection({
  group: 'setup',
  id: 'adminSettings',
  titleKey: 'admin.settings.sectionTitle',
  descriptionKey: 'admin.settings.panelDescription',
  icon: SettingsIcon,
  component: SettingsPanel,
  permission: 'system.settings',
});
