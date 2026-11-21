import { BeaconError } from '@beacon/core';
import type { MvrImportResult, MvrPreview } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useClient } from '../../api/session.js';
import { UploadError, uploadMvrFile } from '../../api/upload.js';
import type { UploadProgress } from '../../api/upload.js';
import { queryKeys } from '../../lib/changes.js';
import { errorMessage } from '../../lib/errors.js';
import { buildImportInput, isStartValid } from '../../lib/mvr.js';
import type { MvrOptions } from '../../lib/mvr.js';
import { rigKeys } from '../../lib/rig-cache.js';
import { checkMvrFile } from '../../lib/scene.js';
import { fileProblemMessage, uploadErrorMessage } from '../../lib/upload-errors.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { Modal } from '../../ui/dialog.js';
import dialog from '../../ui/dialog.module.css';
import { Field } from '../../ui/field.js';
import { UploadIcon } from '../../ui/rig-icons.js';
import { useOpenPanel } from '../open-panel.js';
import styles from './mvr-import-dialog.module.css';
import { MvrPreviewView } from './mvr-preview.js';

export interface MvrImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A file already chosen (dropped on a panel); the dialog starts uploading it. */
  initialFile?: File | null;
}

type Phase =
  | { kind: 'choose' }
  | { kind: 'uploading'; name: string; progress: UploadProgress | null; abort: AbortController }
  | { kind: 'review' }
  | { kind: 'done'; result: MvrImportResult; options: MvrOptions };

const DEFAULT_OPTIONS: MvrOptions = {
  fixtures: 'add',
  renumber: false,
  start: '1',
  patch: true,
  positions: true,
  roomModel: false,
};

const isExpired = (error: unknown): boolean => BeaconError.is(error) && error.code === 'NOT_FOUND';

/**
 * Import a My Virtual Rig (MVR) file: choose, upload, review what would happen (a dry run that
 * re-runs whenever an option changes), import, and a summary. Nothing in the venue changes
 * before the Import button.
 */
export function MvrImportDialog({ open, onOpenChange, initialFile }: MvrImportDialogProps) {
  const { t } = useTranslation();
  const client = useClient();
  const queryClient = useQueryClient();
  const openPanel = useOpenPanel();
  const fileInput = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'choose' });
  const [dragging, setDragging] = useState(false);
  const [chooseError, setChooseError] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [uploadId, setUploadId] = useState('');
  const [preview, setPreview] = useState<MvrPreview | null>(null);
  const [options, setOptions] = useState<MvrOptions>(DEFAULT_OPTIONS);
  const [refreshing, setRefreshing] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [importing, setImporting] = useState(false);
  // The options the shown preview was computed for (the upload preview uses the defaults).
  const previewKey = useRef('');

  const reset = () => {
    setPhase({ kind: 'choose' });
    setChooseError(null);
    setPreview(null);
    setOptions(DEFAULT_OPTIONS);
    setReviewError(null);
    setExpired(false);
    setRefreshing(false);
    setImporting(false);
  };

  const startUpload = async (file: File) => {
    setChooseError(null);
    const problem = checkMvrFile(file);
    if (problem) {
      setChooseError(fileProblemMessage(t, problem, 'mvr'));
      return;
    }
    const abort = new AbortController();
    setPhase({ kind: 'uploading', name: file.name, progress: null, abort });
    try {
      const result = await uploadMvrFile(client, file, {
        signal: abort.signal,
        onProgress: (progress) =>
          setPhase((current) =>
            current.kind === 'uploading' ? { ...current, progress } : current,
          ),
      });
      setFileName(file.name);
      setUploadId(result.uploadId);
      setPreview(result.preview);
      setOptions(DEFAULT_OPTIONS);
      previewKey.current = JSON.stringify(buildImportInput('', DEFAULT_OPTIONS, true));
      setReviewError(null);
      setExpired(false);
      setPhase({ kind: 'review' });
    } catch (error) {
      setPhase({ kind: 'choose' });
      if (!(error instanceof UploadError && error.kind === 'aborted')) {
        setChooseError(uploadErrorMessage(t, error, 'mvr'));
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    reset();
    if (initialFile) void startUpload(initialFile);
    // Start over each time the dialog opens.
  }, [open, initialFile]);

  // Re-run the dry run when an option changes.
  useEffect(() => {
    if (phase.kind !== 'review' || !uploadId) return;
    if (options.renumber && !isStartValid(options.start)) return;
    const key = JSON.stringify(buildImportInput('', options, true));
    if (key === previewKey.current) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setRefreshing(true);
      setReviewError(null);
      client
        .importMvr(buildImportInput(uploadId, options, true))
        .then((result) => {
          if (cancelled) return;
          previewKey.current = key;
          setPreview(result);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          if (isExpired(error)) setExpired(true);
          else setReviewError(errorMessage(t, error));
        })
        .finally(() => {
          if (!cancelled) setRefreshing(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setRefreshing(false);
    };
  }, [phase.kind, uploadId, options, client, t]);

  const runImport = async () => {
    setImporting(true);
    setReviewError(null);
    try {
      const result = await client.importMvr(buildImportInput(uploadId, options, false));
      await Promise.all(
        [
          queryKeys.profiles,
          queryKeys.fixtures,
          queryKeys.patch,
          queryKeys.history,
          rigKeys.scene,
        ].map((key) => queryClient.invalidateQueries({ queryKey: key })),
      );
      setPhase({ kind: 'done', result, options });
    } catch (error) {
      if (isExpired(error)) setExpired(true);
      else setReviewError(errorMessage(t, error));
    } finally {
      setImporting(false);
    }
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file) void startUpload(file);
  };

  const close = () => onOpenChange(false);
  const percent =
    phase.kind === 'uploading' && phase.progress && phase.progress.total > 0
      ? Math.min(100, Math.round((phase.progress.loaded / phase.progress.total) * 100))
      : null;

  const hasGeometry = preview?.geometry.some((g) => g.status === 'used') ?? false;
  const startError =
    options.renumber && !isStartValid(options.start) ? t('mvr.options.startInvalid') : undefined;
  const importCount = preview ? preview.summary.add + preview.summary.update : 0;
  const nothingToImport = !preview || !(importCount > 0 || (options.roomModel && hasGeometry));

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      wide
      title={t('mvr.title')}
      description={t('mvr.description')}
    >
      <div className={dialog.form} data-testid="mvr-dialog" data-phase={phase.kind}>
        {phase.kind === 'choose' ? (
          <>
            {chooseError ? (
              <div className={styles.error} role="alert" data-testid="mvr-choose-error">
                {chooseError}
              </div>
            ) : null}
            <div
              className={`${styles.drop} ${dragging ? styles.dragging : ''}`}
              data-testid="mvr-drop"
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <UploadIcon size={28} />
              <p>{t('mvr.drop')}</p>
              <p className={styles.hint}>{t('mvr.formats')}</p>
              <Button
                size="touch"
                variant="primary"
                data-testid="mvr-choose"
                onClick={() => fileInput.current?.click()}
              >
                {t('mvr.choose')}
              </Button>
              <input
                ref={fileInput}
                type="file"
                hidden
                accept=".mvr"
                data-testid="mvr-file"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void startUpload(file);
                }}
              />
            </div>
          </>
        ) : null}

        {phase.kind === 'uploading' ? (
          <div className={styles.progress} role="status" data-testid="mvr-upload-progress">
            <span>
              {percent === null
                ? t('mvr.upload.working', { name: phase.name })
                : t('mvr.upload.progress', { name: phase.name, percent })}
            </span>
            <progress
              max={100}
              {...(percent === null ? {} : { value: percent })}
              aria-label={t('mvr.upload.progressLabel')}
            />
            <div>
              <Button onClick={() => phase.abort.abort()}>{t('common.cancel')}</Button>
            </div>
          </div>
        ) : null}

        {phase.kind === 'review' && preview ? (
          <>
            <p className={styles.fileLine}>
              {t('mvr.file', { name: fileName })}
              {preview.version ? ` · ${t('mvr.version', { version: preview.version })}` : ''}
            </p>
            {expired ? (
              <div className={styles.error} role="alert" data-testid="mvr-expired">
                <p>{t('mvr.expired')}</p>
                <Button onClick={reset}>{t('mvr.chooseAgain')}</Button>
              </div>
            ) : null}
            <fieldset className={styles.options} disabled={importing || expired}>
              <legend className={styles.legend}>{t('mvr.options.title')}</legend>
              <div
                className={styles.choices}
                role="radiogroup"
                aria-label={t('mvr.options.fixtures')}
              >
                {(['add', 'replace', 'skip'] as const).map((mode) => (
                  <label key={mode} className={styles.choice}>
                    <input
                      type="radio"
                      name="mvr-fixtures"
                      checked={options.fixtures === mode}
                      data-testid={`mvr-fixtures-${mode}`}
                      onChange={() => setOptions({ ...options, fixtures: mode })}
                    />
                    <span>
                      <strong>{t(`mvr.options.fixtures_${mode}`)}</strong>
                      <span className={styles.hint}>{t(`mvr.options.fixtures_${mode}_hint`)}</span>
                    </span>
                  </label>
                ))}
              </div>
              <div className={styles.toggles}>
                <label className={controls.checkbox}>
                  <input
                    type="checkbox"
                    checked={options.renumber}
                    disabled={options.fixtures === 'skip'}
                    data-testid="mvr-renumber"
                    onChange={(event) => setOptions({ ...options, renumber: event.target.checked })}
                  />
                  {t('mvr.options.renumber')}
                </label>
                {options.renumber && options.fixtures !== 'skip' ? (
                  <Field label={t('mvr.options.start')} error={startError} className={styles.start}>
                    <input
                      className={controls.input}
                      type="number"
                      min={1}
                      step={1}
                      value={options.start}
                      data-testid="mvr-start"
                      onChange={(event) => setOptions({ ...options, start: event.target.value })}
                    />
                  </Field>
                ) : null}
                <label className={controls.checkbox}>
                  <input
                    type="checkbox"
                    checked={options.patch}
                    disabled={options.fixtures === 'skip'}
                    data-testid="mvr-patch"
                    onChange={(event) => setOptions({ ...options, patch: event.target.checked })}
                  />
                  {t('mvr.options.patch')}
                </label>
                <label className={controls.checkbox}>
                  <input
                    type="checkbox"
                    checked={options.positions}
                    disabled={options.fixtures === 'skip'}
                    data-testid="mvr-positions"
                    onChange={(event) =>
                      setOptions({ ...options, positions: event.target.checked })
                    }
                  />
                  {t('mvr.options.positions')}
                </label>
                <label className={controls.checkbox}>
                  <input
                    type="checkbox"
                    checked={options.roomModel}
                    disabled={!hasGeometry}
                    data-testid="mvr-room-model"
                    onChange={(event) =>
                      setOptions({ ...options, roomModel: event.target.checked })
                    }
                  />
                  {t('mvr.options.roomModel')}
                </label>
                {hasGeometry ? null : (
                  <span className={styles.hint}>{t('mvr.options.roomModelNone')}</span>
                )}
              </div>
            </fieldset>
            {reviewError ? (
              <div className={styles.error} role="alert" data-testid="mvr-review-error">
                {reviewError}
              </div>
            ) : null}
            <MvrPreviewView preview={preview} refreshing={refreshing} />
          </>
        ) : null}

        {phase.kind === 'done' ? <MvrDone result={phase.result} options={phase.options} /> : null}

        <div className={`${dialog.footer} ${styles.footer}`}>
          {phase.kind === 'done' ? (
            <>
              <Button size="touch" onClick={close}>
                {t('mvr.close')}
              </Button>
              <Button
                size="touch"
                data-testid="mvr-open-patch"
                onClick={() => {
                  openPanel('patch');
                  close();
                }}
              >
                {t('mvr.openPatch')}
              </Button>
              <Button
                size="touch"
                variant="primary"
                data-testid="mvr-open-3d"
                onClick={() => {
                  openPanel('visualizer3d');
                  close();
                }}
              >
                {t('mvr.open3d')}
              </Button>
            </>
          ) : (
            <>
              <Button size="touch" onClick={close}>
                {t('common.cancel')}
              </Button>
              {phase.kind === 'review' ? (
                <>
                  <Button size="touch" disabled={importing} onClick={reset}>
                    {t('mvr.chooseAgain')}
                  </Button>
                  <Button
                    size="touch"
                    variant="primary"
                    data-testid="mvr-import"
                    disabled={
                      importing ||
                      refreshing ||
                      expired ||
                      nothingToImport ||
                      startError !== undefined
                    }
                    onClick={() => void runImport()}
                  >
                    {importing
                      ? t('mvr.importing')
                      : options.fixtures === 'skip'
                        ? t('mvr.importRoom')
                        : t('mvr.import', { count: importCount })}
                  </Button>
                </>
              ) : null}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function MvrDone({ result, options }: { result: MvrImportResult; options: MvrOptions }) {
  const { t } = useTranslation();
  const { summary } = result;
  const roomAdded = options.roomModel && summary.roomModel;
  return (
    <div className={styles.done} data-testid="mvr-done">
      <h3 className={styles.doneTitle}>{t('mvr.done.title')}</h3>
      <ul className={styles.doneList} role="status">
        <li data-testid="mvr-done-created">{t('mvr.done.created', { count: summary.add })}</li>
        <li data-testid="mvr-done-updated">{t('mvr.done.updated', { count: summary.update })}</li>
        <li data-testid="mvr-done-skipped">{t('mvr.done.skipped', { count: summary.skip })}</li>
        {summary.profilesImported > 0 ? (
          <li>{t('mvr.done.profiles', { count: summary.profilesImported })}</li>
        ) : null}
        {summary.patchConflicts > 0 ? (
          <li className={styles.warnText}>
            {t('mvr.done.conflicts', { count: summary.patchConflicts })}
          </li>
        ) : null}
        {roomAdded ? <li data-testid="mvr-done-room">{t('mvr.done.room')}</li> : null}
      </ul>
      {result.warnings.length > 0 ? (
        <div className={styles.warnings}>
          <strong>{t('mvr.warnings', { count: result.warnings.length })}</strong>
          <ul>
            {result.warnings.slice(0, 8).map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
          {result.warnings.length > 8 ? (
            <p>{t('rig.andMore', { count: result.warnings.length - 8 })}</p>
          ) : null}
        </div>
      ) : null}
      <p className={styles.hint}>{t('mvr.done.undo')}</p>
    </div>
  );
}
