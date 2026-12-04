import { profileAdd } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { libraryKeys, previewImport, saveToUserLibrary } from '../api/rig.js';
import type { ImportPreview } from '../api/rig.js';
import { useCan, useClient } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { describeError } from '../lib/command-errors.js';
import type { DescribedError } from '../lib/command-errors.js';
import { profileEditorRequest } from '../state/profile-editor.js';
import { Button } from '../ui/button.js';
import { Modal } from '../ui/dialog.js';
import dialog from '../ui/dialog.module.css';
import { UploadIcon } from '../ui/rig-icons.js';
import { useToast } from '../ui/toast.js';
import { LibraryImportBatch } from './library-import-batch.js';
import styles from './library-import-dialog.module.css';
import { ProfileDetails } from './profile-details.js';
import { RigError } from './rig-error.js';

export const IMPORT_ACCEPT = '.gdtf,.qxf,.json,.xml';

export interface LibraryImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Files already chosen (dropped onto the panel); the dialog starts with them. */
  initialFiles?: readonly File[] | null;
  /** Called after "Edit first" so the panel can bring the Profile Editor forward. */
  onEditRequested: () => void;
}

type Phase =
  | { kind: 'choose' }
  | { kind: 'batch'; files: readonly File[] }
  | { kind: 'working'; filename: string }
  | { kind: 'failed'; filename: string; error: DescribedError }
  | { kind: 'ready'; filename: string; preview: ImportPreview };

/**
 * Import a GDTF, QLC+ (.qxf), Open Fixture Library (.json) or Beacon file. The server converts it
 * and nothing is stored until the user chooses where it goes: the venue, their own library, or the
 * editor for touch-ups first. Several files at once are imported without that review step.
 */
export function LibraryImportDialog({
  open,
  onOpenChange,
  initialFiles,
  onEditRequested,
}: LibraryImportDialogProps) {
  const { t } = useTranslation();
  const client = useClient();
  const can = useCan();
  const run = useRigRun();
  const toast = useToast();
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'choose' });
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<DescribedError | null>(null);

  const convert = async (file: File) => {
    setActionError(null);
    setPhase({ kind: 'working', filename: file.name });
    try {
      const preview = await previewImport(client, file, { filename: file.name });
      setPhase({ kind: 'ready', filename: file.name, preview });
    } catch (error) {
      setPhase({ kind: 'failed', filename: file.name, error: describeError(t, error) });
    }
  };

  /** One file is previewed first; several go to the batch list. */
  const choose = (files: readonly File[]) => {
    const [first] = files;
    if (files.length > 1) setPhase({ kind: 'batch', files });
    else if (first) void convert(first);
  };

  useEffect(() => {
    if (!open) return;
    setPhase({ kind: 'choose' });
    setActionError(null);
    if (initialFiles) choose(initialFiles);
    // Start over each time the dialog opens.
  }, [open, initialFiles]);

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    choose(Array.from(event.dataTransfer.files));
  };

  const guarded = async (action: (profile: FixtureProfile) => Promise<void> | void) => {
    if (phase.kind !== 'ready') return;
    setBusy(true);
    setActionError(null);
    try {
      await action(phase.preview.profile);
    } catch (error) {
      setActionError(describeError(t, error));
    } finally {
      setBusy(false);
    }
  };

  const addToVenue = () =>
    guarded(async (profile) => {
      const result = await run(profileAdd, profile);
      toast.push({
        kind: 'success',
        message: t(
          result.created
            ? 'libraryPanel.import.addedToVenue'
            : 'libraryPanel.import.alreadyInVenue',
          {
            name: `${profile.manufacturer} ${profile.model}`,
          },
        ),
      });
      onOpenChange(false);
    });

  const saveToMine = () =>
    guarded(async (profile) => {
      const result = await saveToUserLibrary(client, profile);
      await queryClient.invalidateQueries({ queryKey: libraryKeys.all });
      toast.push({
        kind: 'success',
        message: t(
          result.created ? 'libraryPanel.import.savedToMine' : 'libraryPanel.import.updatedInMine',
          {
            name: `${profile.manufacturer} ${profile.model}`,
          },
        ),
      });
      onOpenChange(false);
    });

  const editFirst = () =>
    guarded((profile) => {
      profileEditorRequest.openDraft(
        profile,
        t('libraryPanel.import.draftNote', { file: phase.kind === 'ready' ? phase.filename : '' }),
      );
      onOpenChange(false);
      onEditRequested();
    });

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={t('libraryPanel.import.title')}
      description={t('libraryPanel.import.description')}
    >
      <div className={dialog.form}>
        {phase.kind === 'choose' || phase.kind === 'failed' ? (
          <>
            {phase.kind === 'failed' ? (
              <RigError
                error={{
                  ...phase.error,
                  message: t('libraryPanel.import.failed', {
                    file: phase.filename,
                    reason: phase.error.message,
                  }),
                }}
              />
            ) : null}
            <div
              className={`${styles.drop} ${dragging ? styles.dragging : ''}`}
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <UploadIcon size={28} />
              <p>{t('libraryPanel.import.drop')}</p>
              <p className={styles.formats}>{t('libraryPanel.import.formats')}</p>
              <Button size="touch" variant="primary" onClick={() => input.current?.click()}>
                {t('libraryPanel.import.choose')}
              </Button>
              <input
                ref={input}
                type="file"
                accept={IMPORT_ACCEPT}
                multiple
                className="sr-only"
                aria-label={t('libraryPanel.import.fileInput')}
                data-testid="import-file-input"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = '';
                  choose(files);
                }}
              />
            </div>
          </>
        ) : null}

        {phase.kind === 'working' ? (
          <p role="status" className={styles.working}>
            {t('libraryPanel.import.working', { file: phase.filename })}
          </p>
        ) : null}

        {phase.kind === 'ready' ? (
          <>
            <p className={styles.summary} role="status">
              {t('libraryPanel.import.converted', {
                file: phase.filename,
                format: t(`libraryPanel.import.format.${phase.preview.format}`),
              })}
            </p>
            {phase.preview.warnings.length > 0 ? (
              <div className={styles.warnings} role="status">
                <strong>
                  {t('libraryPanel.import.warnings', { count: phase.preview.warnings.length })}
                </strong>
                <ul>
                  {phase.preview.warnings.slice(0, 12).map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
                {phase.preview.warnings.length > 12 ? (
                  <p>{t('rig.andMore', { count: phase.preview.warnings.length - 12 })}</p>
                ) : null}
              </div>
            ) : null}
            <div className={styles.details}>
              <ProfileDetails profile={phase.preview.profile} heading="h3" />
            </div>
            {actionError ? <RigError error={actionError} /> : null}
          </>
        ) : null}

        {phase.kind === 'batch' ? (
          <LibraryImportBatch
            files={phase.files}
            onChooseAgain={() => setPhase({ kind: 'choose' })}
            onClose={() => onOpenChange(false)}
          />
        ) : null}

        {phase.kind !== 'batch' ? (
          <div className={dialog.footer}>
            <Button size="touch" onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            {phase.kind === 'failed' ? (
              <Button size="touch" onClick={() => setPhase({ kind: 'choose' })}>
                {t('libraryPanel.import.tryAnother')}
              </Button>
            ) : null}
            {phase.kind === 'ready' ? (
              <>
                <Button size="touch" disabled={busy} onClick={() => setPhase({ kind: 'choose' })}>
                  {t('libraryPanel.import.tryAnother')}
                </Button>
                {can('library.edit') ? (
                  <>
                    <Button size="touch" disabled={busy} onClick={() => void editFirst()}>
                      {t('libraryPanel.import.editFirst')}
                    </Button>
                    <Button size="touch" disabled={busy} onClick={() => void saveToMine()}>
                      {t('libraryPanel.import.saveToMine')}
                    </Button>
                    <Button
                      size="touch"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void addToVenue()}
                    >
                      {t('libraryPanel.import.addToVenue')}
                    </Button>
                  </>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  );
}
