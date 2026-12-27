import { ADMIN_PIN_LENGTH_MAX, PIN_MIN_LENGTH, cuelistUpdate, settingsUpdate } from '@beacon/core';
import type { Settings, SettingsPatch } from '@beacon/core';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CERTIFICATE_PATH, useAdminSettings, useTlsStatus } from '../api/admin.js';
import { useCuelists, useProgramRun } from '../api/program.js';
import { useCan } from '../api/session.js';
import { errorMessage } from '../lib/errors.js';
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
  /** What changing a value a preset gives unlinks. */
  presetUnlink: Settings['presets.unlink'];
  snapAt: '0' | '0.5';
  restoreHouseReleaseSec: string;
  createHouseLook: boolean;
  host: string;
  port: string;
  https: boolean;
  /** The shortest PIN an Admin may be given. */
  adminPinLength: string;
  startupMode: Settings['startup.mode'];
  /** Auto-save (SPEC §13): automatic snapshots of the open show. */
  autosaveEnabled: boolean;
  autosaveIntervalEnabled: boolean;
  autosaveIntervalMinutes: string;
  autosaveOnlyIfChanged: boolean;
  autosaveChangesEnabled: boolean;
  autosaveChanges: string;
  autosaveKeep: string;
  /** Restore points (SPEC §13): the triggers that were already there, now switchable. */
  restoreShowLock: boolean;
  restoreShowLockOnlyIfChanged: boolean;
  restoreService: boolean;
  restoreServiceIdleHours: string;
  restorePco: boolean;
}

export type SettingsErrorKey =
  | 'backTime'
  | 'restoreHouseReleaseSec'
  | 'host'
  | 'port'
  | 'adminPinLength'
  | 'autosaveIntervalMinutes'
  | 'autosaveChanges'
  | 'autosaveKeep'
  | 'restoreServiceIdleHours';

export type SettingsErrors = Partial<Record<SettingsErrorKey, 'required' | 'range' | 'format'>>;

export function draftFrom(settings: Settings): SettingsDraft {
  const back = settings['playback.backTimeSec'];
  return {
    confirmReleaseAll: settings['playback.confirmReleaseAll'],
    confirmRestoreHouse: settings['playback.confirmRestoreHouse'],
    backTimeEnabled: back !== null,
    backTime: back === null ? '' : String(back),
    backFromFirst: settings['playback.backFromFirst'],
    presetUnlink: settings['presets.unlink'],
    snapAt: settings['playback.snapAt'] === 0.5 ? '0.5' : '0',
    restoreHouseReleaseSec: String(settings['playback.restoreHouseReleaseSec']),
    createHouseLook: settings['venue.createHouseLook'],
    host: settings['network.host'],
    port: String(settings['network.port']),
    https: settings['network.https'],
    adminPinLength: String(settings['security.adminPinLength'] ?? PIN_MIN_LENGTH),
    startupMode: settings['startup.mode'],
    autosaveEnabled: settings['autosave.enabled'] ?? true,
    autosaveIntervalEnabled: settings['autosave.intervalEnabled'] ?? true,
    autosaveIntervalMinutes: String(settings['autosave.intervalMinutes'] ?? 30),
    autosaveOnlyIfChanged: settings['autosave.onlyIfChanged'] ?? true,
    autosaveChangesEnabled: settings['autosave.changesEnabled'] ?? false,
    autosaveChanges: String(settings['autosave.changes'] ?? 50),
    autosaveKeep: String(settings['autosave.keep'] ?? 48),
    restoreShowLock: settings['restorePoints.showLock.enabled'] ?? true,
    restoreShowLockOnlyIfChanged: settings['restorePoints.showLock.onlyIfChanged'] ?? true,
    restoreService: settings['restorePoints.service.enabled'] ?? true,
    restoreServiceIdleHours: String(settings['restorePoints.service.idleHours'] ?? 2),
    restorePco: settings['restorePoints.pco.enabled'] ?? true,
  };
}

/** Limits of the Auto-save numbers (the server enforces the same). */
export const AUTOSAVE_LIMITS = {
  intervalMinutes: { min: 5, max: 1440 },
  changes: { min: 5, max: 10_000 },
  keep: { min: 5, max: 500 },
  idleHours: { min: 1, max: 24 },
} as const;

function parseWhole(text: string, min: number, max: number): number | 'required' | 'range' {
  if (text.trim() === '') return 'required';
  const value = Number(text);
  return Number.isInteger(value) && value >= min && value <= max ? value : 'range';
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

  if (draft.presetUnlink !== settings['presets.unlink']) {
    patch['presets.unlink'] = draft.presetUnlink;
  }

  const snapAt = draft.snapAt === '0.5' ? 0.5 : 0;
  if (snapAt !== settings['playback.snapAt']) patch['playback.snapAt'] = snapAt;

  const release = parseSeconds(draft.restoreHouseReleaseSec);
  if (typeof release === 'string') errors.restoreHouseReleaseSec = release;
  else if (release !== settings['playback.restoreHouseReleaseSec']) {
    patch['playback.restoreHouseReleaseSec'] = release;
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

  if (draft.https !== settings['network.https']) patch['network.https'] = draft.https;

  if (draft.startupMode !== settings['startup.mode']) patch['startup.mode'] = draft.startupMode;

  // Auto-save. A number whose switch is off is not checked: it keeps its saved value.
  const bool = (draftValue: boolean, key: AutosaveBooleanKey) => {
    if (draftValue !== (settings[key] ?? AUTOSAVE_BOOLEAN_DEFAULTS[key])) patch[key] = draftValue;
  };
  bool(draft.autosaveEnabled, 'autosave.enabled');
  bool(draft.autosaveIntervalEnabled, 'autosave.intervalEnabled');
  bool(draft.autosaveOnlyIfChanged, 'autosave.onlyIfChanged');
  bool(draft.autosaveChangesEnabled, 'autosave.changesEnabled');
  bool(draft.restoreShowLock, 'restorePoints.showLock.enabled');
  bool(draft.restoreShowLockOnlyIfChanged, 'restorePoints.showLock.onlyIfChanged');
  bool(draft.restoreService, 'restorePoints.service.enabled');
  bool(draft.restorePco, 'restorePoints.pco.enabled');
  const whole = (
    text: string,
    active: boolean,
    limits: { min: number; max: number },
    errorKey: SettingsErrorKey,
    key: NumberKey,
  ) => {
    const parsed = parseWhole(text, limits.min, limits.max);
    if (typeof parsed === 'string') {
      if (active) errors[errorKey] = parsed;
    } else if (parsed !== (settings[key] ?? NUMBER_DEFAULTS[key])) {
      patch[key] = parsed;
    }
  };
  whole(
    draft.autosaveIntervalMinutes,
    draft.autosaveEnabled && draft.autosaveIntervalEnabled,
    AUTOSAVE_LIMITS.intervalMinutes,
    'autosaveIntervalMinutes',
    'autosave.intervalMinutes',
  );
  whole(
    draft.autosaveChanges,
    draft.autosaveEnabled && draft.autosaveChangesEnabled,
    AUTOSAVE_LIMITS.changes,
    'autosaveChanges',
    'autosave.changes',
  );
  whole(
    draft.autosaveKeep,
    draft.autosaveEnabled,
    AUTOSAVE_LIMITS.keep,
    'autosaveKeep',
    'autosave.keep',
  );
  whole(
    draft.restoreServiceIdleHours,
    draft.restoreService,
    AUTOSAVE_LIMITS.idleHours,
    'restoreServiceIdleHours',
    'restorePoints.service.idleHours',
  );

  whole(
    draft.adminPinLength,
    true,
    { min: PIN_MIN_LENGTH, max: ADMIN_PIN_LENGTH_MAX },
    'adminPinLength',
    'security.adminPinLength',
  );

  return { patch, errors };
}

type AutosaveBooleanKey =
  | 'autosave.enabled'
  | 'autosave.intervalEnabled'
  | 'autosave.onlyIfChanged'
  | 'autosave.changesEnabled'
  | 'restorePoints.showLock.enabled'
  | 'restorePoints.showLock.onlyIfChanged'
  | 'restorePoints.service.enabled'
  | 'restorePoints.pco.enabled';
type NumberKey =
  | 'security.adminPinLength'
  | 'autosave.intervalMinutes'
  | 'autosave.changes'
  | 'autosave.keep'
  | 'restorePoints.service.idleHours';
const AUTOSAVE_BOOLEAN_DEFAULTS: Record<AutosaveBooleanKey, boolean> = {
  'autosave.enabled': true,
  'autosave.intervalEnabled': true,
  'autosave.onlyIfChanged': true,
  'autosave.changesEnabled': false,
  'restorePoints.showLock.enabled': true,
  'restorePoints.showLock.onlyIfChanged': true,
  'restorePoints.service.enabled': true,
  'restorePoints.pco.enabled': true,
};
const NUMBER_DEFAULTS: Record<NumberKey, number> = {
  'security.adminPinLength': PIN_MIN_LENGTH,
  'autosave.intervalMinutes': 30,
  'autosave.changes': 50,
  'autosave.keep': 48,
  'restorePoints.service.idleHours': 2,
};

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
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div>
      <label className={controls.checkbox}>
        <input
          type="checkbox"
          checked={props.checked}
          disabled={props.disabled === true}
          onChange={(event) => props.onChange(event.target.checked)}
        />
        {props.label}
      </label>
      {props.hint ? <div className={controls.hint}>{props.hint}</div> : null}
    </div>
  );
}

/** Every cuelist of the open show with its Auto play switch; a change is saved at once. */
function AutoPlayGroup() {
  const { t } = useTranslation();
  const toast = useToast();
  const run = useProgramRun();
  const canEdit = useCan()('program.edit');
  const cuelists = useCuelists();
  const lists = cuelists.data ?? [];
  const toggle = async (cuelistId: string, autoPlay: boolean) => {
    try {
      await run(cuelistUpdate, { cuelistId, autoPlay });
    } catch (e) {
      toast.push({ kind: 'error', message: errorMessage(t, e) });
    }
  };
  return (
    <Group title={t('admin.settings.autoPlayTitle')} note={t('admin.settings.autoPlayNote')}>
      {lists.length === 0 ? (
        <p className={panel.muted}>{t('admin.settings.autoPlayNone')}</p>
      ) : (
        lists.map((list) => (
          <Check
            key={list.id}
            label={`${list.number}  ${list.name}`}
            hint={t('admin.settings.autoPlayCues', { count: list.cueCount })}
            checked={list.autoPlay}
            disabled={!canEdit}
            onChange={(value) => void toggle(list.id, value)}
          />
        ))
      )}
    </Group>
  );
}

/** Whether HTTPS is being served now, and the certificate to install on other devices. */
function HttpsStatus() {
  const { t } = useTranslation();
  const tls = useTlsStatus().data;
  if (!tls) return null;
  if (tls.error !== null) {
    return (
      <p className={admin.warning} role="alert">
        {t('admin.settings.httpsError', { error: tls.error })}
      </p>
    );
  }
  if (!tls.active) return null;
  if (tls.fingerprint === null) {
    return <p className={admin.note}>{t('admin.settings.httpsOwn')}</p>;
  }
  return (
    <div className={admin.note}>
      <p>{t('admin.settings.httpsTrust')}</p>
      <p>
        <a href={CERTIFICATE_PATH} download="beacon.crt">
          {t('admin.settings.httpsDownload')}
        </a>
      </p>
      <p>
        {t('admin.settings.httpsFingerprint')} <code>{tls.fingerprint}</code>
      </p>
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
  const restartNeeded =
    'network.host' in patch || 'network.port' in patch || 'network.https' in patch;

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
          <Field
            label={t('admin.settings.presetUnlink')}
            hint={t('admin.settings.presetUnlinkHint')}
          >
            <select
              className={controls.select}
              value={draft.presetUnlink}
              onChange={(event) =>
                set('presetUnlink', event.target.value as SettingsDraft['presetUnlink'])
              }
            >
              <option value="type">{t('admin.settings.presetUnlinkType')}</option>
              <option value="preset">{t('admin.settings.presetUnlinkAll')}</option>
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

      <Group title={t('admin.settings.venue')}>
        <Check
          label={t('admin.settings.createHouseLook')}
          hint={t('admin.settings.createHouseLookHint')}
          checked={draft.createHouseLook}
          onChange={(value) => set('createHouseLook', value)}
        />
      </Group>

      <Group title={t('admin.settings.autosave')} note={t('admin.settings.autosaveNote')}>
        <Check
          label={t('admin.settings.autosaveEnabled')}
          checked={draft.autosaveEnabled}
          onChange={(value) => set('autosaveEnabled', value)}
        />
        <Check
          label={t('admin.settings.autosaveInterval')}
          checked={draft.autosaveIntervalEnabled}
          disabled={!draft.autosaveEnabled}
          onChange={(value) => set('autosaveIntervalEnabled', value)}
        />
        <div className={admin.formGrid}>
          <Field
            label={t('admin.settings.autosaveIntervalMinutes')}
            error={errorText('autosaveIntervalMinutes')}
          >
            <input
              className={controls.input}
              type="number"
              inputMode="numeric"
              min={AUTOSAVE_LIMITS.intervalMinutes.min}
              max={AUTOSAVE_LIMITS.intervalMinutes.max}
              step={1}
              disabled={!draft.autosaveEnabled || !draft.autosaveIntervalEnabled}
              value={draft.autosaveIntervalMinutes}
              onChange={(event) => set('autosaveIntervalMinutes', event.target.value)}
            />
          </Field>
        </div>
        <Check
          label={t('admin.settings.autosaveOnlyIfChanged')}
          hint={t('admin.settings.autosaveOnlyIfChangedHint')}
          checked={draft.autosaveOnlyIfChanged}
          disabled={!draft.autosaveEnabled || !draft.autosaveIntervalEnabled}
          onChange={(value) => set('autosaveOnlyIfChanged', value)}
        />
        <Check
          label={t('admin.settings.autosaveChangesEnabled')}
          hint={t('admin.settings.autosaveChangesHint')}
          checked={draft.autosaveChangesEnabled}
          disabled={!draft.autosaveEnabled}
          onChange={(value) => set('autosaveChangesEnabled', value)}
        />
        <div className={admin.formGrid}>
          <Field label={t('admin.settings.autosaveChanges')} error={errorText('autosaveChanges')}>
            <input
              className={controls.input}
              type="number"
              inputMode="numeric"
              min={AUTOSAVE_LIMITS.changes.min}
              max={AUTOSAVE_LIMITS.changes.max}
              step={1}
              disabled={!draft.autosaveEnabled || !draft.autosaveChangesEnabled}
              value={draft.autosaveChanges}
              onChange={(event) => set('autosaveChanges', event.target.value)}
            />
          </Field>
        </div>
        <div className={admin.formGrid}>
          <Field
            label={t('admin.settings.autosaveKeep')}
            hint={t('admin.settings.autosaveKeepHint')}
            error={errorText('autosaveKeep')}
          >
            <input
              className={controls.input}
              type="number"
              inputMode="numeric"
              min={AUTOSAVE_LIMITS.keep.min}
              max={AUTOSAVE_LIMITS.keep.max}
              step={1}
              disabled={!draft.autosaveEnabled}
              value={draft.autosaveKeep}
              onChange={(event) => set('autosaveKeep', event.target.value)}
            />
          </Field>
        </div>
      </Group>

      <Group title={t('admin.settings.restorePoints')} note={t('admin.settings.restorePointsNote')}>
        <Check
          label={t('admin.settings.restoreShowLock')}
          checked={draft.restoreShowLock}
          onChange={(value) => set('restoreShowLock', value)}
        />
        <Check
          label={t('admin.settings.autosaveOnlyIfChanged')}
          hint={t('admin.settings.autosaveOnlyIfChangedHint')}
          checked={draft.restoreShowLockOnlyIfChanged}
          disabled={!draft.restoreShowLock}
          onChange={(value) => set('restoreShowLockOnlyIfChanged', value)}
        />
        <Check
          label={t('admin.settings.restoreService')}
          hint={t('admin.settings.restoreServiceHint')}
          checked={draft.restoreService}
          onChange={(value) => set('restoreService', value)}
        />
        <div className={admin.formGrid}>
          <Field
            label={t('admin.settings.restoreServiceIdleHours')}
            error={errorText('restoreServiceIdleHours')}
          >
            <input
              className={controls.input}
              type="number"
              inputMode="numeric"
              min={AUTOSAVE_LIMITS.idleHours.min}
              max={AUTOSAVE_LIMITS.idleHours.max}
              step={1}
              disabled={!draft.restoreService}
              value={draft.restoreServiceIdleHours}
              onChange={(event) => set('restoreServiceIdleHours', event.target.value)}
            />
          </Field>
        </div>
        <Check
          label={t('admin.settings.restorePco')}
          checked={draft.restorePco}
          onChange={(value) => set('restorePco', value)}
        />
      </Group>

      <Group title={t('admin.settings.signIn')}>
        <div className={admin.formGrid}>
          <Field
            label={t('admin.settings.adminPinLength')}
            hint={t('admin.settings.adminPinLengthHint')}
            error={errorText('adminPinLength')}
          >
            <input
              className={controls.input}
              type="number"
              inputMode="numeric"
              min={PIN_MIN_LENGTH}
              max={ADMIN_PIN_LENGTH_MAX}
              step={1}
              value={draft.adminPinLength}
              onChange={(event) => set('adminPinLength', event.target.value)}
            />
          </Field>
        </div>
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
        <Check
          label={t('admin.settings.https')}
          hint={t('admin.settings.httpsHint')}
          checked={draft.https}
          onChange={(value) => set('https', value)}
        />
        <HttpsStatus />
      </Group>
      <AutoPlayGroup />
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
