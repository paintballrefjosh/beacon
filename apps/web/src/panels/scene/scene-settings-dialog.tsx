import type { SceneUnit } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useVenueScene } from '../../api/rig-queries.js';
import { useSceneUpdates } from '../../api/scene.js';
import { useClient } from '../../api/session.js';
import { UploadError, uploadRoomModelFile } from '../../api/upload.js';
import type { UploadProgress } from '../../api/upload.js';
import { errorMessage } from '../../lib/errors.js';
import { queryKeys } from '../../lib/changes.js';
import { rigKeys } from '../../lib/rig-cache.js';
import {
  SCENE_UNITS,
  checkModelFile,
  fitModelToStage,
  isSceneUnit,
  modelSizeMeters,
  sizeLooksWrong,
} from '../../lib/scene.js';
import type { ModelBounds } from '../../lib/scene.js';
import { fileProblemMessage, uploadErrorMessage } from '../../lib/upload-errors.js';
import { Button } from '../../ui/button.js';
import controls from '../../ui/controls.module.css';
import { ConfirmDialog, Modal } from '../../ui/dialog.js';
import { ErrorBanner, Field } from '../../ui/field.js';
import { UploadIcon } from '../../ui/rig-icons.js';
import { useToast } from '../../ui/toast.js';
import { NumField } from './num-field.js';
import styles from './scene-settings-dialog.module.css';

export interface SceneSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The stage area (its centre and size), for "Fit model to stage". */
  stage?: { widthM: number; depthM: number; x?: number; y?: number } | undefined;
  /** The loaded model's box in file coordinates (the 3D view knows it); enables the size line and Fit. */
  bounds?: ModelBounds | null | undefined;
}

/** The floor color the 3D view uses when none is set. */
export const DEFAULT_FLOOR_COLOR = '#10141a';

const formatMeters = (n: number): string => String(Math.round(n * 10) / 10);

/**
 * "Room & scene": the room model (upload, units, axis, placement), haze and floor of the 3D
 * view. Every change applies live and is saved as one undo step per burst of edits.
 */
export function SceneSettingsDialog(props: SceneSettingsDialogProps) {
  const { t } = useTranslation();
  const { open, onOpenChange } = props;
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const sceneQuery = useVenueScene();
  const { scene, update, flush, error: updateError, clearError } = useSceneUpdates();
  const model = scene?.model;

  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [upload, setUpload] = useState<{
    name: string;
    progress: UploadProgress | null;
    abort: AbortController;
  } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  // Units and axis for the first upload (afterwards they are edited on the model itself).
  const [firstUnits, setFirstUnits] = useState<SceneUnit>('m');
  const [firstUpAxis, setFirstUpAxis] = useState<'y' | 'z'>('y');

  useEffect(() => {
    if (open) {
      setUploadError(null);
      clearError();
    } else void flush();
  }, [open, flush, clearError]);

  const startUpload = async (file: File) => {
    setUploadError(null);
    const problem = checkModelFile(file);
    if (problem) {
      setUploadError(fileProblemMessage(t, problem, 'model'));
      return;
    }
    await flush();
    const abort = new AbortController();
    setUpload({ name: file.name, progress: null, abort });
    try {
      const result = await uploadRoomModelFile(client, file, {
        ...(model ? {} : { units: firstUnits, upAxis: firstUpAxis }),
        signal: abort.signal,
        onProgress: (progress) =>
          setUpload((current) => (current ? { ...current, progress } : current)),
      });
      queryClient.setQueryData(rigKeys.scene, result.scene);
      void queryClient.invalidateQueries({ queryKey: queryKeys.history });
      toast.push({
        kind: 'success',
        message: t(model ? 'scene.upload.replaced' : 'scene.upload.done', {
          name: result.model.name,
        }),
      });
    } catch (error) {
      if (!(error instanceof UploadError && error.kind === 'aborted')) {
        setUploadError(uploadErrorMessage(t, error, 'model'));
      }
    } finally {
      setUpload(null);
    }
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (file && !upload) void startUpload(file);
  };

  const removeModel = async () => {
    setRemoving(true);
    try {
      await flush();
      const next = await client.removeRoomModel();
      queryClient.setQueryData(rigKeys.scene, next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.history });
      setConfirmRemove(false);
      toast.push({ kind: 'success', message: t('scene.removed') });
    } catch (error) {
      setConfirmRemove(false);
      setUploadError(errorMessage(t, error));
    } finally {
      setRemoving(false);
    }
  };

  const size = model && props.bounds ? modelSizeMeters(props.bounds, model) : null;
  const percent =
    upload?.progress && upload.progress.total > 0
      ? Math.min(100, Math.round((upload.progress.loaded / upload.progress.total) * 100))
      : null;

  const placement = (
    <>
      <div className={styles.row}>
        <Field label={t('scene.units')} hint={t('scene.unitsHint')}>
          <select
            className={controls.select}
            data-testid="scene-units"
            value={model?.units ?? firstUnits}
            onChange={(event) => {
              const value = event.target.value;
              if (!isSceneUnit(value)) return;
              if (model) update({ model: { units: value } });
              else setFirstUnits(value);
            }}
          >
            {SCENE_UNITS.map((unit) => (
              <option key={unit} value={unit}>
                {t(`scene.unit.${unit}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('scene.upAxis')} hint={t('scene.upAxisHint')}>
          <select
            className={controls.select}
            data-testid="scene-upaxis"
            value={model?.upAxis ?? firstUpAxis}
            onChange={(event) => {
              const value = event.target.value === 'z' ? 'z' : 'y';
              if (model) update({ model: { upAxis: value } });
              else setFirstUpAxis(value);
            }}
          >
            <option value="y">{t('scene.upAxisY')}</option>
            <option value="z">{t('scene.upAxisZ')}</option>
          </select>
        </Field>
      </div>
      {model ? (
        <>
          <NumField
            label={t('scene.scale')}
            value={model.scale}
            min={0}
            exclusiveMin
            max={10_000}
            step={0.1}
            testId="scene-scale"
            onCommit={(scale) => update({ model: { scale } })}
          />
          <div className={styles.row}>
            {(['x', 'y', 'z'] as const).map((axis) => (
              <NumField
                key={axis}
                label={t('scene.position', { axis: axis.toUpperCase() })}
                value={model.position[axis]}
                step={0.1}
                testId={`scene-pos-${axis}`}
                onCommit={(value) => update({ model: { position: { [axis]: value } } })}
              />
            ))}
          </div>
          <div className={styles.row}>
            {(['x', 'y', 'z'] as const).map((axis) => (
              <NumField
                key={axis}
                label={t('scene.rotation', { axis: axis.toUpperCase() })}
                value={model.rotationDeg[axis]}
                min={-3600}
                max={3600}
                step={1}
                testId={`scene-rot-${axis}`}
                onCommit={(value) => update({ model: { rotationDeg: { [axis]: value } } })}
              />
            ))}
          </div>
          {size ? (
            <p
              className={sizeLooksWrong(size) ? styles.warn : styles.hint}
              data-testid="scene-size"
              role={sizeLooksWrong(size) ? 'status' : undefined}
            >
              {t('scene.size', {
                x: formatMeters(size.x),
                y: formatMeters(size.y),
                z: formatMeters(size.z),
              })}
              {sizeLooksWrong(size) ? ` ${t('scene.sizeWrong')}` : ''}
            </p>
          ) : null}
          {props.bounds && props.stage ? (
            <div className={styles.row}>
              <Button
                data-testid="scene-fit"
                title={t('scene.fitHint')}
                onClick={() => {
                  if (!props.bounds || !props.stage) return;
                  update({
                    model: { position: fitModelToStage(props.bounds, model, props.stage) },
                  });
                }}
              >
                {t('scene.fit')}
              </Button>
              <span className={styles.hint}>{t('scene.fitHint')}</span>
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );

  return (
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        title={t('scene.title')}
        description={t('scene.description')}
        wide
        footer={
          <Button
            size="touch"
            variant="primary"
            data-testid="scene-done"
            onClick={() => onOpenChange(false)}
          >
            {t('common.done')}
          </Button>
        }
      >
        <div data-testid="scene-dialog" className={styles.body}>
          {sceneQuery.isError ? (
            <ErrorBanner title={errorMessage(t, sceneQuery.error)} />
          ) : !scene ? (
            <p className={styles.hint}>{t('common.loading')}</p>
          ) : null}
          {updateError ? (
            <ErrorBanner title={t('scene.saveFailed', { reason: updateError })} />
          ) : null}

          {scene ? (
            <div className={styles.columns}>
              <fieldset className={styles.group}>
                <legend className={styles.legend}>{t('scene.model')}</legend>
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  accept=".glb,.gltf,model/gltf-binary,model/gltf+json"
                  data-testid="scene-model-file"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file) void startUpload(file);
                  }}
                />
                {upload ? (
                  <div
                    className={styles.progress}
                    role="status"
                    data-testid="scene-upload-progress"
                  >
                    <span>
                      {percent === null
                        ? t('scene.upload.working', { name: upload.name })
                        : t('scene.upload.progress', { name: upload.name, percent })}
                    </span>
                    <progress
                      max={100}
                      {...(percent === null ? {} : { value: percent })}
                      aria-label={t('scene.upload.progressLabel')}
                    />
                    <Button onClick={() => upload.abort.abort()}>{t('common.cancel')}</Button>
                  </div>
                ) : (
                  <div
                    className={`${styles.drop} ${dragging ? styles.dragging : ''} ${model ? styles.dropCompact : ''}`}
                    data-testid="scene-drop"
                    onDragOver={(event) => {
                      event.preventDefault();
                      setDragging(true);
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={onDrop}
                  >
                    {model ? null : <UploadIcon size={28} />}
                    <p>{model ? t('scene.dropReplace') : t('scene.drop')}</p>
                    <div className={styles.row}>
                      <Button
                        variant={model ? 'default' : 'primary'}
                        data-testid={model ? 'scene-replace' : 'scene-choose'}
                        onClick={() => fileInput.current?.click()}
                      >
                        {model ? t('scene.replace') : t('scene.choose')}
                      </Button>
                      {model ? (
                        <Button
                          variant="danger"
                          data-testid="scene-remove"
                          onClick={() => setConfirmRemove(true)}
                        >
                          {t('scene.remove')}
                        </Button>
                      ) : null}
                    </div>
                    <p className={styles.hint}>{t('scene.formats')}</p>
                  </div>
                )}
                {uploadError ? (
                  <div className={styles.error} role="alert" data-testid="scene-upload-error">
                    {uploadError}
                  </div>
                ) : null}
                {model ? (
                  <>
                    <Field label={t('scene.name')}>
                      <input
                        key={model.modelId}
                        className={controls.input}
                        defaultValue={model.name}
                        maxLength={200}
                        data-testid="scene-name"
                        onChange={(event) => {
                          const name = event.target.value.trim();
                          if (name) update({ model: { name } });
                        }}
                      />
                    </Field>
                    <label className={controls.checkbox}>
                      <input
                        type="checkbox"
                        checked={model.visible}
                        data-testid="scene-visible"
                        onChange={(event) => update({ model: { visible: event.target.checked } })}
                      />
                      {t('scene.visible')}
                    </label>
                  </>
                ) : null}
                {placement}
              </fieldset>

              <div className={styles.side}>
                <fieldset className={styles.group}>
                  <legend className={styles.legend}>{t('scene.haze')}</legend>
                  <label className={controls.checkbox}>
                    <input
                      type="checkbox"
                      checked={scene.haze.enabled}
                      data-testid="scene-haze-enabled"
                      onChange={(event) => update({ haze: { enabled: event.target.checked } })}
                    />
                    {t('scene.hazeOn')}
                  </label>
                  <Field
                    label={t('scene.density', { percent: Math.round(scene.haze.density * 100) })}
                    hint={t('scene.hazeHint')}
                  >
                    <input
                      className={styles.slider}
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={scene.haze.density}
                      disabled={!scene.haze.enabled}
                      data-testid="scene-haze-density"
                      onChange={(event) =>
                        update({ haze: { density: Number(event.target.value) } })
                      }
                    />
                  </Field>
                </fieldset>

                <fieldset className={styles.group}>
                  <legend className={styles.legend}>{t('scene.floor')}</legend>
                  <label className={controls.checkbox}>
                    <input
                      type="checkbox"
                      checked={scene.floor.visible}
                      data-testid="scene-floor-visible"
                      onChange={(event) => update({ floor: { visible: event.target.checked } })}
                    />
                    {t('scene.floorVisible')}
                  </label>
                  <div className={styles.row}>
                    <Field label={t('scene.floorColor')}>
                      <input
                        type="color"
                        className={styles.color}
                        value={scene.floor.color ?? DEFAULT_FLOOR_COLOR}
                        disabled={!scene.floor.visible}
                        data-testid="scene-floor-color"
                        onChange={(event) => update({ floor: { color: event.target.value } })}
                      />
                    </Field>
                    <Button
                      disabled={scene.floor.color === undefined}
                      data-testid="scene-floor-default"
                      onClick={() => update({ floor: { color: null } })}
                    >
                      {t('scene.floorDefault')}
                    </Button>
                  </div>
                </fieldset>
              </div>
            </div>
          ) : null}
        </div>
      </Modal>
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t('scene.removeTitle')}
        message={t('scene.removeMessage', { name: model?.name ?? '' })}
        confirmLabel={t('scene.remove')}
        danger
        busy={removing}
        onConfirm={() => void removeModel()}
      />
    </>
  );
}
