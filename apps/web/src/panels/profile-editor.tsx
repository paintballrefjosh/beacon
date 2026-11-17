import { profileAdd, profileUpdate } from '@beacon/core';
import type { FixtureMode, FixtureProfile } from '@beacon/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { libraryKeys, saveToUserLibrary, useFixtures, useProfiles } from '../api/rig.js';
import { useCan, useClient } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import type { DescribedError } from '../lib/command-errors.js';
import {
  blankProfile,
  describeIssuePath,
  duplicateMode,
  emptyMode,
  sameProfile,
  validateProfile,
} from '../lib/profile-edit.js';
import { profileEditorRequest, useProfileEditorRequest } from '../state/profile-editor.js';
import { Button } from '../ui/button.js';
import controls from '../ui/controls.module.css';
import { ConfirmDialog } from '../ui/dialog.js';
import { Field } from '../ui/field.js';
import panel from '../ui/panel.module.css';
import { TrashIcon, WrenchIcon } from '../ui/rig-icons.js';
import { useToast } from '../ui/toast.js';
import { useQueryClient } from '@tanstack/react-query';
import { definePanel } from './panel-definition.js';
import styles from './profile-editor.module.css';
import { ProfileLiveTest } from './profile-live-test.js';
import { ProfileModeEditor } from './profile-mode-editor.js';
import { RigError } from './rig-error.js';

type Origin = 'venue' | 'new' | 'draft';

interface Loaded {
  /** The profile being edited (the working copy). */
  draft: FixtureProfile;
  /** What it was when loaded or last saved; differing means unsaved changes. */
  baseline: FixtureProfile;
  origin: Origin;
  note?: string | undefined;
}

const NEW_VALUE = '__unsaved__';

/** Profile Editor: edit a fixture type of this venue (or a new one) and test it on a real light. */
function ProfileEditorPanel() {
  const { t } = useTranslation();
  const can = useCan();
  const client = useClient();
  const run = useRigRun();
  const toast = useToast();
  const queryClient = useQueryClient();
  const profiles = useProfiles();
  const fixtures = useFixtures();
  const request = useProfileEditorRequest();
  const canEdit = can('library.edit');

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [modeIndex, setModeIndex] = useState(0);
  const [pending, setPending] = useState<Loaded | null>(null);
  const [error, setError] = useState<DescribedError | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const handled = useRef<number | null>(null);

  const draft = loaded?.draft ?? null;
  // A profile that is not in the venue yet counts as unsaved even before the first edit.
  const dirty = loaded
    ? loaded.origin !== 'venue' || !sameProfile(loaded.draft, loaded.baseline)
    : false;
  const validation = useMemo(() => (draft ? validateProfile(draft) : null), [draft]);
  const mode: FixtureMode | undefined =
    draft?.modes[Math.min(modeIndex, (draft?.modes.length ?? 1) - 1)];
  const effectiveModeIndex = draft ? Math.min(modeIndex, draft.modes.length - 1) : 0;

  const usedBy = useMemo(
    () => (fixtures.data ?? []).filter((f) => draft !== null && f.profileId === draft.id),
    [fixtures.data, draft],
  );

  const fromProfile = (profile: FixtureProfile, origin: Origin, note?: string): Loaded => ({
    draft: structuredClone(profile),
    baseline: structuredClone(profile),
    origin,
    note,
  });
  const startNew = () =>
    startLoad(
      fromProfile(
        blankProfile({
          mode: t('profileEditor.defaultMode'),
          channelName: t('profileEditor.defaultChannel'),
        }),
        'new',
      ),
    );

  const startLoad = (next: Loaded) => {
    if (dirty) {
      setPending(next);
      return;
    }
    apply(next);
  };
  const apply = (next: Loaded) => {
    setLoaded(next);
    setModeIndex(0);
    setError(null);
    setPending(null);
  };

  // Another panel asked us to open something (Fixture Library: "Edit a copy", "Import").
  useEffect(() => {
    if (!request || handled.current === request.nonce) return;
    if (request.kind === 'draft') {
      handled.current = request.nonce;
      startLoad(fromProfile(request.profile, 'draft', request.note));
      profileEditorRequest.clear();
    } else {
      const found = profiles.data?.find((p) => p.id === request.profileId);
      if (!found) return; // wait for the profile list
      handled.current = request.nonce;
      startLoad(fromProfile(found, 'venue'));
      profileEditorRequest.clear();
    }
    // `startLoad` closes over `dirty`, which is what we want at the time of the request.
  }, [request, profiles.data]);

  const update = (change: (p: FixtureProfile) => FixtureProfile) => {
    setLoaded((current) => (current ? { ...current, draft: change(current.draft) } : current));
    setError(null);
  };
  const updateMode = (next: FixtureMode) =>
    update((p) => ({ ...p, modes: p.modes.map((m, i) => (i === effectiveModeIndex ? next : m)) }));

  const afterSave = (saved: FixtureProfile, origin: Origin = 'venue') => {
    setLoaded({ draft: structuredClone(saved), baseline: structuredClone(saved), origin });
  };

  const saveToVenue = async () => {
    if (!loaded || !validation?.ok) return;
    setBusy(true);
    setError(null);
    try {
      if (loaded.origin === 'venue') {
        const rest = validation.profile;
        const result = await run(profileUpdate, {
          profileId: validation.profile.id,
          changes: {
            manufacturer: rest.manufacturer,
            model: rest.model,
            shortName: rest.shortName,
            revision: rest.revision,
            modes: rest.modes,
          },
        });
        afterSave(result.profile);
        toast.push({ kind: 'success', message: t('profileEditor.savedToVenue') });
      } else {
        const result = await run(profileAdd, validation.profile);
        afterSave(result.profile);
        toast.push({
          kind: 'success',
          message: t(
            result.created ? 'profileEditor.addedToVenue' : 'profileEditor.alreadyInVenue',
          ),
        });
      }
    } catch (e) {
      setError(describeError(t, e));
    } finally {
      setBusy(false);
    }
  };

  const saveToMine = async () => {
    if (!validation?.ok) return;
    setBusy(true);
    setError(null);
    try {
      const result = await saveToUserLibrary(client, validation.profile);
      await queryClient.invalidateQueries({ queryKey: libraryKeys.all });
      toast.push({
        kind: 'success',
        message: t(
          result.created ? 'libraryPanel.import.savedToMine' : 'libraryPanel.import.updatedInMine',
          {
            name: `${validation.profile.manufacturer} ${validation.profile.model}`,
          },
        ),
      });
    } catch (e) {
      setError(describeError(t, e));
    } finally {
      setBusy(false);
    }
  };

  const revert = () => {
    if (!loaded) return;
    setLoaded({ ...loaded, draft: structuredClone(loaded.baseline) });
    setError(null);
  };

  const invalidChannels = useMemo(() => {
    const set = new Set<number>();
    if (validation && !validation.ok) {
      for (const issue of validation.issues) {
        if (
          issue.path[0] === 'modes' &&
          issue.path[1] === effectiveModeIndex &&
          issue.path[2] === 'channels'
        ) {
          const index = issue.path[3];
          if (typeof index === 'number') set.add(index);
        }
      }
    }
    return set;
  }, [validation, effectiveModeIndex]);

  const issueLines = useMemo(() => {
    if (!draft || !validation || validation.ok) return [];
    return validation.issues.slice(0, 10).map((issue) => {
      const where = describeIssuePath(draft, issue.path, {
        mode: (name) => t('profileEditor.issue.mode', { name }),
        channel: (n) => t('profileEditor.issue.channel', { n }),
        capability: (n) => t('profileEditor.issue.range', { n }),
      });
      return where ? `${where}: ${issue.message}` : issue.message;
    });
  }, [draft, validation, t]);

  // ---- empty state -----------------------------------------------------------------------

  const picker = (
    <Field label={t('profileEditor.profile')} className={styles.picker}>
      <select
        className={controls.select}
        value={loaded?.origin === 'venue' ? loaded.draft.id : loaded ? NEW_VALUE : ''}
        onChange={(event) => {
          const found = profiles.data?.find((p) => p.id === event.target.value);
          if (found) startLoad(fromProfile(found, 'venue'));
        }}
      >
        <option value="" disabled>
          {t('profileEditor.choose')}
        </option>
        {loaded && loaded.origin !== 'venue' ? (
          <option value={NEW_VALUE}>
            {t('profileEditor.unsaved', {
              name: `${loaded.draft.manufacturer} ${loaded.draft.model}`,
            })}
          </option>
        ) : null}
        {(profiles.data ?? []).map((p) => (
          <option key={p.id} value={p.id}>
            {p.manufacturer} {p.model}
          </option>
        ))}
      </select>
    </Field>
  );

  if (profiles.isError) {
    return (
      <div className={panel.root}>
        <div className={panel.empty} role="status">
          {t('profileEditor.noShow')}
        </div>
      </div>
    );
  }

  return (
    <div className={panel.root}>
      <div className={panel.toolbar} role="toolbar" aria-label={t('profileEditor.toolbar')}>
        {picker}
        {canEdit ? <Button onClick={startNew}>{t('profileEditor.newProfile')}</Button> : null}
        <span className={panel.spacer} />
        {loaded && canEdit ? (
          <>
            <Button disabled={!dirty || busy} onClick={revert}>
              {t('profileEditor.revert')}
            </Button>
            <Button disabled={busy || !validation?.ok} onClick={() => void saveToMine()}>
              {t('profileEditor.saveToMine')}
            </Button>
            <Button
              variant="primary"
              disabled={busy || !validation?.ok || (loaded.origin === 'venue' && !dirty)}
              onClick={() => void saveToVenue()}
            >
              {loaded.origin === 'venue' ? t('profileEditor.save') : t('profileEditor.addToVenue')}
            </Button>
          </>
        ) : null}
      </div>

      {!loaded || !draft ? (
        <div className={panel.empty}>
          <WrenchIcon size={28} />
          <p>{canEdit ? t('profileEditor.emptyEdit') : t('profileEditor.emptyView')}</p>
          {canEdit ? (
            <Button variant="primary" size="touch" onClick={startNew}>
              {t('profileEditor.newProfile')}
            </Button>
          ) : null}
        </div>
      ) : (
        <>
          {loaded.note ? <p className={styles.note}>{loaded.note}</p> : null}
          {loaded.origin !== 'venue' ? (
            <p className={styles.note} role="status">
              {t('profileEditor.notInVenueYet')}
            </p>
          ) : usedBy.length > 0 ? (
            <p className={styles.note}>{t('profileEditor.usedBy', { count: usedBy.length })}</p>
          ) : null}
          {dirty ? (
            <p className={styles.dirty} role="status">
              {t('profileEditor.unsavedChanges')}
            </p>
          ) : null}
          {issueLines.length > 0 ? (
            <div className={controls.errorBanner} role="alert">
              <strong>{t('profileEditor.fixThese', { count: issueLines.length })}</strong>
              <ul>
                {issueLines.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {error ? <RigError error={error} /> : null}

          <fieldset className={styles.meta} disabled={!canEdit}>
            <legend className="sr-only">{t('profileEditor.details')}</legend>
            <Field label={t('profileEditor.manufacturer')}>
              <input
                className={controls.input}
                value={draft.manufacturer}
                maxLength={200}
                onChange={(event) => update((p) => ({ ...p, manufacturer: event.target.value }))}
              />
            </Field>
            <Field label={t('profileEditor.model')}>
              <input
                className={controls.input}
                value={draft.model}
                maxLength={200}
                onChange={(event) => update((p) => ({ ...p, model: event.target.value }))}
              />
            </Field>
            <Field label={t('profileEditor.shortName')} hint={t('profileEditor.shortNameHint')}>
              <input
                className={controls.input}
                value={draft.shortName}
                maxLength={32}
                onChange={(event) => update((p) => ({ ...p, shortName: event.target.value }))}
              />
            </Field>
            <Field label={t('profileEditor.revision')}>
              <input
                className={controls.input}
                value={draft.revision}
                maxLength={64}
                onChange={(event) => update((p) => ({ ...p, revision: event.target.value }))}
              />
            </Field>
          </fieldset>

          <section className={panel.section} aria-label={t('profileEditor.modes')}>
            <h2 className={panel.sectionTitle}>{t('profileEditor.modes')}</h2>
            <div className={styles.modeBar}>
              <div role="tablist" aria-label={t('profileEditor.modes')} className={styles.tabs}>
                {draft.modes.map((m, i) => (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={i === effectiveModeIndex}
                    className={styles.tab}
                    onClick={() => setModeIndex(i)}
                  >
                    {m.name || t('profileEditor.unnamedMode')}
                    <span className={styles.muted}>
                      {' '}
                      · {t('profileDetails.footprint', { count: m.footprint })}
                    </span>
                  </button>
                ))}
              </div>
              {canEdit ? (
                <div className={styles.modeActions}>
                  <Button
                    onClick={() => {
                      update((p) => ({
                        ...p,
                        modes: [
                          ...p.modes,
                          emptyMode(t('profileEditor.newModeName', { n: p.modes.length + 1 })),
                        ],
                      }));
                      setModeIndex(draft.modes.length);
                    }}
                  >
                    {t('profileEditor.addMode')}
                  </Button>
                  {mode ? (
                    <Button
                      onClick={() => {
                        update((p) => ({
                          ...p,
                          modes: [
                            ...p.modes,
                            duplicateMode(mode, t('profileEditor.copyName', { name: mode.name })),
                          ],
                        }));
                        setModeIndex(draft.modes.length);
                      }}
                    >
                      {t('profileEditor.duplicateMode')}
                    </Button>
                  ) : null}
                  <Button
                    variant="danger"
                    disabled={draft.modes.length <= 1}
                    title={draft.modes.length <= 1 ? t('profileEditor.lastMode') : undefined}
                    onClick={() => setConfirmDelete(effectiveModeIndex)}
                  >
                    <TrashIcon size={16} />
                    {t('profileEditor.deleteMode')}
                  </Button>
                </div>
              ) : null}
            </div>
            {mode ? (
              <>
                <Field label={t('profileEditor.modeName')} className={styles.modeName}>
                  <input
                    className={controls.input}
                    value={mode.name}
                    maxLength={200}
                    disabled={!canEdit}
                    onChange={(event) => updateMode({ ...mode, name: event.target.value })}
                  />
                </Field>
                <ProfileModeEditor
                  mode={mode}
                  onChange={updateMode}
                  invalidChannels={invalidChannels}
                  disabled={!canEdit}
                />
              </>
            ) : null}
          </section>

          {mode ? (
            <section className={panel.section} aria-label={t('profileEditor.live.title')}>
              <h2 className={panel.sectionTitle}>{t('profileEditor.live.title')}</h2>
              <ProfileLiveTest
                key={mode.id}
                mode={mode}
                fixtures={usedBy}
                allowed={can('output.configure')}
              />
            </section>
          ) : null}
        </>
      )}

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        title={t('profileEditor.discardTitle')}
        message={t('profileEditor.discardMessage')}
        confirmLabel={t('profileEditor.discard')}
        danger
        onConfirm={() => {
          if (pending) apply(pending);
        }}
      />
      <ConfirmDialog
        open={confirmDelete !== null && mode !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
        title={t('profileEditor.deleteModeTitle')}
        message={t('profileEditor.deleteModeMessage', { name: mode?.name ?? '' })}
        confirmLabel={t('profileEditor.deleteMode')}
        danger
        onConfirm={() => {
          if (confirmDelete === null) return;
          update((p) => ({ ...p, modes: p.modes.filter((_, i) => i !== confirmDelete) }));
          setModeIndex(0);
          setConfirmDelete(null);
        }}
      />
    </div>
  );
}

export const profileEditorPanel = definePanel({
  id: 'profileEditor',
  titleKey: 'profileEditor.panelTitle',
  descriptionKey: 'profileEditor.panelDescription',
  icon: WrenchIcon,
  component: ProfileEditorPanel,
  permission: 'library.edit',
  singleton: true,
});
